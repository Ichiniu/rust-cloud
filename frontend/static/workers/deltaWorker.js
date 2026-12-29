/**
 * OxiCloud — delta-upload worker ("upload only what changed").
 *
 * Runs the whole client side of the delta protocol off the main thread:
 *
 *   read 8 MiB slices ─► FastCDC chunk + BLAKE3 (WASM, same crate and
 *   parameters as the server) ─► negotiate hash batches ─► upload only
 *   the missing chunks (framed, bounded concurrency) ─► commit.
 *
 * The stages OVERLAP: negotiation of batch N and uploads of its missing
 * chunks run while batch N+1 is still being hashed, so wall-clock time
 * approaches max(hash time, upload time) instead of their sum. RAM stays
 * flat: chunk bytes are re-sliced from the File at upload time, never
 * hoarded.
 *
 * Protocol with the spawner:
 *   in  : { file: File, folderId: string, name: string, csrfToken: string }
 *   out : { type: 'progress', hashedBytes, reusedBytes, uploadedBytes, totalBytes }
 *         { type: 'done', status, body }      — conclusive HTTP outcome
 *         { type: 'fallback', reason }        — do a plain byte upload
 */

// The worker is served verbatim from /static at `{base}/workers/<name>.js`
// in both dev and the static build. Derive the deployment base path from
// our own URL (empty at the root) so the vendored WASM import and the API
// calls below stay inside the app subtree under subpath deployments —
// a plain worker script can't read SvelteKit's `$app/paths`.
const BASE = self.location.pathname.replace(/\/workers\/[^/]*$/, '');
const WASM_GLUE_URL = `${BASE}/vendors/hash-wasm/oxicloud_hash_wasm.js`;

/** File read granularity — large enough to amortize Blob→ArrayBuffer. */
const SLICE_BYTES = 8 * 1024 * 1024;
/** Negotiate after this many freshly hashed chunks (~128 MiB of content). */
const NEGOTIATE_BATCH = 512;
/** Default maximum size of a PUT body, including chunk-frame headers.
 *  A chunk is indivisible: one frame larger than the limit travels alone.
 *  A timed-out PUT can be retried in smaller groups of whole frames. */
const UPLOAD_BATCH_BYTES_DEFAULT = 8 * 1024 * 1024;
/** Reclaim consumed queue slots periodically. A head cursor makes dequeue O(1);
 *  compaction bounds the backing array when hashing stays ahead of the network. */
const UPLOAD_QUEUE_COMPACT_AT = 4096;
/** Concurrent chunk-PUT requests per file so RTT / disk sync on one batch
 *  overlaps with outbound network transfer on the others (saturating 150+ Mbps
 *  links over HTTP/2). */
const UPLOAD_CONCURRENCY = 3;
/** Re-commit attempts when the server answers 409 still_missing. */
const COMMIT_RETRIES = 2;
/** How many times to retry a failed chunk PUT before reporting the file as
 *  failed (option C: skip file, don't restart the whole session). */
const CHUNK_PUT_MAX_RETRIES = 5;

/** Maximum time (ms) a single request waits for network recovery before giving up (12 hours). */
const MAX_NETWORK_WAIT_MS = 12 * 60 * 60 * 1000;
/** HTTP status codes indicating a temporary server or gateway failure. */
const INTERRUPTED_STATUSES = new Set([408, 499, 504, 524]);
const TRANSIENT_HTTP_STATUSES = new Set([...INTERRUPTED_STATUSES, 502, 503, 520, 521, 522, 523]);

/**
 * Typed view of the dedicated-worker global scope (jsconfig targets the
 * DOM lib, where `self` is a Window — cast to what this worker uses).
 * @type {{ onmessage: ((event: MessageEvent) => void) | null,
 *          postMessage: (message: unknown) => void,
 *          addEventListener?: (type: string, listener: () => void, options?: { once?: boolean }) => void,
 *          removeEventListener?: (type: string, listener: () => void) => void }}
 */
const workerScope = /** @type {any} */ (self);

/**
 * One chunk occurrence, in file order.
 * @typedef {{ h: string, s: number, offset: number, reused?: boolean, uploaded?: boolean }} WorkerChunk
 */

/** @returns {Promise<any>} the initialized WASM module */
async function loadWasm() {
    const mod = await import(WASM_GLUE_URL);
    await mod.default();
    return mod;
}

/** @type {((msg: { ok?: boolean, csrfToken?: string, networkError?: boolean }) => void) | null} */
let pendingAuthRefreshResolve = null;
let workerStarted = false;

workerScope.onmessage = async (event) => {
    const data = /** @type {any} */ (event.data);
    if (data && data.type === 'auth-refreshed') {
        if (pendingAuthRefreshResolve) {
            const resolve = pendingAuthRefreshResolve;
            pendingAuthRefreshResolve = null;
            resolve(data);
        }
        return;
    }
    if (workerStarted) return;
    workerStarted = true;

    const { file, folderId, name, csrfToken, uploadBatchBytes } = /** @type {{ file: File, folderId: string, name: string, csrfToken: string, uploadBatchBytes?: number }} */ (data);
    let currentCsrfToken = csrfToken || '';
    // Per-upload override sourced from `window.oxi.UPLOAD_BATCH_BYTES`
    // in the main thread. Falls back to the module default (8 MiB).
    const uploadBatchBytesEff =
        typeof uploadBatchBytes === 'number' && Number.isFinite(uploadBatchBytes) && uploadBatchBytes > 0
            ? uploadBatchBytes
            : UPLOAD_BATCH_BYTES_DEFAULT;

    /**
     * Forward a log line to the main-thread orchestrator, which routes it
     * through the shared `loglevel` logger (namespace `oxi:upload`). Worker
     * can't `import 'loglevel'` — it's served from /static and isn't
     * bundler-resolved — so postMessage is the transport.
     *
     * @param {'debug'|'info'|'warn'|'error'} level
     * @param {string} msg
     * @param {Record<string, unknown>=} extra
     */
    const log = (level, msg, extra) =>
        workerScope.postMessage({ type: 'log', level, msg, extra });

    /**
     * Wrap a long-running fetch so the main-thread stall watchdog stays
     * fresh while the worker is legitimately awaiting the network. The
     * watchdog resets on every worker → main-thread message; heartbeats
     * every 5 s keep it from firing during a slow commit, chunk PUT, or
     * while waiting for a dropped connection to recover.
     * Cleanup in `finally` runs regardless of resolve / reject.
     *
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    const withHeartbeat = async (fn) => {
        const hb = setInterval(() => workerScope.postMessage({ type: 'heartbeat' }), 5000);
        try {
            return await fn();
        } finally {
            clearInterval(hb);
        }
    };

    /** @param {string} reason */
    const fallback = (reason) => {
        log('warn', `worker fallback: ${reason}`);
        workerScope.postMessage({ type: 'fallback', reason });
    };

    /**
     * Pause until either the browser signals `online` or the backoff delay elapses.
     * @param {number} attempt
     */
    const waitForNetworkRecovery = (attempt) => {
        const delayMs = Math.min(15_000, 2_000 * (2 ** Math.min(attempt, 3)));
        return new Promise((resolve) => {
            let settled = false;
            /** @type {ReturnType<typeof setTimeout>} */
            let timer;
            const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (typeof workerScope.removeEventListener === 'function') {
                    workerScope.removeEventListener('online', onOnline);
                }
                resolve(undefined);
            };
            const onOnline = () => {
                // Short settle delay so OS routing/DNS finishes coming up.
                clearTimeout(timer);
                timer = setTimeout(done, 500);
            };
            timer = setTimeout(done, delayMs);
            if (
                typeof navigator !== 'undefined' &&
                navigator.onLine === false &&
                typeof workerScope.addEventListener === 'function'
            ) {
                workerScope.addEventListener('online', onOnline, { once: true });
            }
        });
    };

    /** @type {Promise<{ ok?: boolean, csrfToken?: string, networkError?: boolean }> | null} */
    let authRefreshInFlight = null;

    /** Ask the main thread to refresh the session (401 during multi-hour uploads). */
    const requestAuthRefresh = () => {
        if (authRefreshInFlight) return authRefreshInFlight;
        authRefreshInFlight = new Promise((resolve) => {
            const timeout = setTimeout(() => {
                pendingAuthRefreshResolve = null;
                resolve({ ok: false });
            }, 30_000);
            pendingAuthRefreshResolve = (msg) => {
                clearTimeout(timeout);
                if (msg && msg.ok && typeof msg.csrfToken === 'string') {
                    currentCsrfToken = msg.csrfToken;
                }
                resolve(msg || { ok: false });
            };
            workerScope.postMessage({ type: 'refresh-auth' });
        }).finally(() => {
            authRefreshInFlight = null;
        });
        return authRefreshInFlight;
    };

    // All PUT lanes and negotiation share the server's per-caller budget.
    // A successful parallel request must not clear another lane's wait.
    let retryAt = 0;
    let phase = 'uploading';
    let reportedState = phase;
    const waiting = new Map();
    const reportState = () => {
        const state = retryAt > Date.now() ? 'rate_limited' : waiting.values().next().value || phase;
        if (state === reportedState) return;
        reportedState = state;
        workerScope.postMessage({ type: 'status', state });
    };

    /**
     * Execute a fetch that pauses and waits for network recovery on disconnects
     * or transient gateway blips, and auto-refreshes expired sessions on 401.
     *
     * @param {() => { url: string, init: RequestInit }} buildRequest
     * @param {string} description
     * @param {() => Promise<Response | undefined>} [beforeReplay] Reconcile an
     *   interrupted PUT after backoff. Return a conclusive response or retry.
     * @returns {Promise<Response>}
     */
    const resilientFetch = (buildRequest, description, beforeReplay) =>
        withHeartbeat(async () => {
            const firstFailureAt = Date.now();
            const lane = Symbol();
            let authRetried = false;
            let interrupted = false;
            try {
                for (let attempt = 0; ; attempt++) {
                    while (retryAt > Date.now()) {
                        // eslint-disable-next-line no-await-in-loop -- another lane can extend the cooldown
                        await new Promise((resolve) => setTimeout(resolve, retryAt - Date.now()));
                    }
                    reportState();
                    if (interrupted && beforeReplay) {
                        interrupted = false;
                        // eslint-disable-next-line no-await-in-loop -- check receipts before retransmission
                        const result = await beforeReplay();
                        if (result) return result;
                        if (retryAt > Date.now()) continue;
                    }
                    const { url, init } = buildRequest();
                    /** @type {Response} */
                    let response;
                    try {
                        // eslint-disable-next-line no-await-in-loop -- intentional retry/wait loop
                        response = await fetch(url, init);
                    } catch (err) {
                        if (Date.now() - firstFailureAt >= MAX_NETWORK_WAIT_MS) throw err;
                        interrupted = true;
                        if (waiting.get(lane) !== 'waiting_network') {
                            waiting.set(lane, 'waiting_network');
                            reportState();
                            log('warn', `connection lost during ${description} — waiting for network to return`, {
                                error: err instanceof Error ? err.message : String(err)
                            });
                        }
                        // eslint-disable-next-line no-await-in-loop -- backoff while offline
                        await waitForNetworkRecovery(attempt);
                        continue;
                    }

                    if ((response.status === 401 || response.status === 403) && !authRetried) {
                        authRetried = true;
                        // eslint-disable-next-line no-await-in-loop -- refresh once on 401/403 (stale session or rotated CSRF token)
                        const refreshed = await requestAuthRefresh();
                        if (refreshed.ok) {
                            log('info', `session/CSRF refreshed during ${description} (HTTP ${response.status}) — resuming upload`);
                            continue;
                        }
                        if (refreshed.networkError && Date.now() - firstFailureAt < MAX_NETWORK_WAIT_MS) {
                            authRetried = false;
                            if (waiting.get(lane) !== 'waiting_network') {
                                waiting.set(lane, 'waiting_network');
                                reportState();
                                log('warn', `connection lost refreshing session during ${description} — waiting for network`);
                            }
                            // eslint-disable-next-line no-await-in-loop -- wait for network before retry
                            await waitForNetworkRecovery(attempt);
                            continue;
                        }
                        return response;
                    }

                    if (response.status === 429) {
                        const now = Date.now();
                        const hint = response.headers.get('Retry-After')?.trim() || '';
                        const requestedMs = /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - now;
                        // Older OxiCloud instances require a full 60 s of silence.
                        const delayMs = Number.isFinite(requestedMs) && requestedMs > 0 ? requestedMs : 61_000;
                        if (now + delayMs - firstFailureAt > MAX_NETWORK_WAIT_MS) return response;
                        waiting.delete(lane);
                        retryAt = Math.max(retryAt, now + delayMs);
                        reportState();
                        log('warn', `rate limited (HTTP 429) during ${description} — retrying in ${Math.round(delayMs / 1000)}s`);
                        continue;
                    }

                    if (TRANSIENT_HTTP_STATUSES.has(response.status)) {
                        if (Date.now() - firstFailureAt >= MAX_NETWORK_WAIT_MS) return response;
                        interrupted = INTERRUPTED_STATUSES.has(response.status);
                        if (waiting.get(lane) !== 'waiting_server') {
                            waiting.set(lane, 'waiting_server');
                            reportState();
                            log('warn', `transient HTTP ${response.status} during ${description} — waiting to retry`);
                        }
                        // eslint-disable-next-line no-await-in-loop -- backoff on transient HTTP status
                        await waitForNetworkRecovery(attempt);
                        continue;
                    }

                    return response;
                }
            } finally {
                waiting.delete(lane);
                reportState();
            }
        });

    log('info', `worker start`, { file: name, size: file.size });

    /** @returns {Record<string, string>} */
    const buildMutHeaders = () => {
        /** @type {Record<string, string>} */
        const headers = { 'Content-Type': 'application/json' };
        if (currentCsrfToken) headers['X-CSRF-Token'] = currentCsrfToken;
        return headers;
    };

    let wasm;
    try {
        wasm = await loadWasm();
        log('debug', 'wasm loaded');
    } catch (err) {
        fallback(`wasm unavailable: ${err instanceof Error ? err.message : String(err)}`);
        return;
    }

    // ── Shared pipeline state ─────────────────────────────────────
    /** @type {WorkerChunk[]} */
    const chunks = []; // every occurrence, in file order
    /** @type {Map<string, WorkerChunk>} */
    const firstByHash = new Map(); // one lookup for both negotiation and recovery
    let reusedBytes = 0;
    let uploadedBytes = 0;
    let hashedBytes = 0;
    let failed = /** @type {string | null} */ (null);

    let lastProgress = 0;
    const progress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastProgress < 150) return;
        lastProgress = now;
        workerScope.postMessage({
            type: 'progress',
            hashedBytes,
            reusedBytes,
            uploadedBytes,
            totalBytes: file.size
        });
    };

    // ── Upload stage: bounded-concurrency drain of uploadByHash ──
    /** @type {(WorkerChunk | undefined)[]} */
    const uploadQueue = [];
    let uploadHead = 0;
    /** @type {Promise<void>[]} */
    const uploadWorkers = [];
    let uploadsClosed = false;
    /** @type {(() => void)[]} */
    const wakeUploaders = [];
    const signalUploaders = () => {
        while (wakeUploaders.length > 0) {
            const w = wakeUploaders.pop();
            if (w) w();
        }
    };

    /** Share the same user-scoped lookup between first negotiation and
     * ambiguous PUT outcomes. Never interpret a malformed reply as a receipt. */
    const fetchMissing = async (/** @type {WorkerChunk[]} */ batch) => {
        const body = JSON.stringify({ chunks: batch.map(({ h, s }) => ({ h, s })) });
        const response = await resilientFetch(
            () => ({
                url: `${BASE}/api/files/delta/negotiate`,
                init: { method: 'POST', headers: buildMutHeaders(), body }
            }),
            'negotiate'
        );
        if (!response.ok) return { response, missing: null };
        const { missing } = await response.json();
        const requested = new Set(batch.map((c) => c.h));
        if (!Array.isArray(missing) || missing.some((h) => !requested.has(h))) {
            throw new Error('invalid missing hashes in negotiate response');
        }
        return { response, missing: new Set(missing) };
    };

    /** Read each contiguous range once, preserving [u32 BE len][bytes]
     * frames and skipping any deduplicated gaps in the source file. */
    const encodeFrames = async (/** @type {WorkerChunk[]} */ batch) => {
        const total = batch.reduce((n, c) => n + 4 + c.s, 0);
        const wire = new Uint8Array(total);
        const view = new DataView(wire.buffer);
        let at = 0;
        for (let i = 0; i < batch.length;) {
            const start = batch[i].offset;
            let end = start + batch[i].s;
            let next = i + 1;
            while (next < batch.length && batch[next].offset === end) {
                end += batch[next++].s;
            }
            // eslint-disable-next-line no-await-in-loop -- one bounded range at a time
            const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
            if (bytes.length !== end - start) throw new Error('incomplete upload file read');
            while (i < next) {
                const c = batch[i++];
                const offset = c.offset - start;
                view.setUint32(at, c.s, false);
                wire.set(bytes.subarray(offset, offset + c.s), at + 4);
                at += 4 + c.s;
            }
        }
        return wire;
    };

    /**
     * Select a bounded request without copying the rest of the queue. The same
     * framing budget applies to initial uploads and commit-time recovery.
     * Always take one chunk, even when its frame alone exceeds the budget:
     * splitting a content-addressed chunk would change the protocol.
     * @param {(WorkerChunk | undefined)[]} pending
     * @param {number} start
     * @param {number} [budget]
     */
    const takeBatch = (pending, start, budget = uploadBatchBytesEff) => {
        /** @type {WorkerChunk[]} */
        const batch = [];
        let bytes = 0;
        let next = start;
        while (next < pending.length) {
            const c = /** @type {WorkerChunk} */ (pending[next]);
            const frameBytes = 4 + c.s;
            if (batch.length > 0 && bytes + frameBytes > budget) break;
            batch.push(c);
            bytes += frameBytes;
            next++;
        }
        return { batch, next };
    };

    // Commit recovery can request an already counted hash a second time.
    const acknowledge = (/** @type {WorkerChunk} */ c) => {
        if (c.uploaded) return;
        c.uploaded = true;
        if (c.reused) {
            reusedBytes -= c.s;
            c.reused = false;
        }
        uploadedBytes += c.s;
    };

    /** Drain one lane's bounded batch. Remove confirmed frames from the
     * caller's private copy so an outer retry won't replay completed parts. */
    const putBatch = async (/** @type {WorkerChunk[]} */ pending) => {
        let budget = uploadBatchBytesEff;
        for (;;) {
            let { batch } = takeBatch(pending, 0, budget);
            // eslint-disable-next-line no-await-in-loop -- keep one request per lane
            let wire = await encodeFrames(batch);
            log('debug', `chunk PUT: ${batch.length} chunks, ${wire.length} bytes`);

            const beforeReplay = async () => {
                const { response, missing } = await fetchMissing(batch);
                // If all frames are now claimable, this lookup confirms the
                // whole request. The final commit still verifies every byte.
                if (!missing || missing.size === 0) return response;
                if (batch.length === 1) return;
                const retry = batch.filter((c) => missing.has(c.h));
                for (const c of batch) {
                    if (!missing.has(c.h)) acknowledge(c);
                }
                pending.splice(0, batch.length, ...retry);
                // Reduce only the disrupted lane's current batch. Other lanes
                // and fresh batches retain the configured throughput budget.
                budget = Math.floor(wire.length / 2);
                batch = takeBatch(pending, 0, budget).batch;
                wire = await encodeFrames(batch);
            };

            // eslint-disable-next-line no-await-in-loop -- finish each split before taking the next
            const response = await resilientFetch(
                () => ({
                    url: `${BASE}/api/files/delta/chunks`,
                    init: {
                        method: 'PUT',
                        headers: {
                            'Content-Type': 'application/octet-stream',
                            ...(currentCsrfToken ? { 'X-CSRF-Token': currentCsrfToken } : {})
                        },
                        body: wire
                    }
                }),
                'chunk PUT',
                beforeReplay
            );
            if (!response.ok) return response;
            for (const c of batch) acknowledge(c);
            pending.splice(0, batch.length);
            progress();
            if (pending.length === 0) return response;
        }
    };

    const uploadLoop = async () => {
        while (!failed) {
            const { batch, next } = takeBatch(uploadQueue, uploadHead);
            while (uploadHead < next) {
                uploadQueue[uploadHead] = undefined;
                uploadHead++;
            }
            if (uploadHead === uploadQueue.length) {
                uploadQueue.length = 0;
                uploadHead = 0;
            } else if (
                uploadHead >= UPLOAD_QUEUE_COMPACT_AT &&
                uploadHead * 2 >= uploadQueue.length
            ) {
                uploadQueue.copyWithin(0, uploadHead);
                uploadQueue.length -= uploadHead;
                uploadHead = 0;
            }
            if (batch.length === 0) {
                if (uploadsClosed) return;
                // eslint-disable-next-line no-await-in-loop -- queue wait
                await new Promise((resolve) => {
                    wakeUploaders.push(/** @type {() => void} */ (resolve));
                });
                continue;
            }
            // Retry this batch up to CHUNK_PUT_MAX_RETRIES times before
            // giving up — option C: report the file failed, skip it, but
            // do NOT restart the whole upload session from 0%.
            let putOk = false;
            for (let putAttempt = 0; putAttempt <= CHUNK_PUT_MAX_RETRIES && !failed; putAttempt++) {
                try {
                    if (putAttempt > 0) {
                        const backoffMs = Math.min(16_000, 2_000 * (2 ** Math.min(putAttempt - 1, 3)));
                        log('warn', `chunk PUT retry ${putAttempt}/${CHUNK_PUT_MAX_RETRIES} — waiting ${Math.round(backoffMs / 1000)}s`);
                        // eslint-disable-next-line no-await-in-loop -- backoff before retry
                        await new Promise((resolve) => setTimeout(resolve, backoffMs));
                    }
                    // eslint-disable-next-line no-await-in-loop -- bounded by pool size
                    const response = await putBatch(batch);
                    if (response.ok) {
                        putOk = true;
                        break;
                    }
                    // Non-retryable client errors (4xx except 429 which resilientFetch already handles)
                    if (response.status >= 400 && response.status < 500) {
                        failed = `chunk PUT failed permanently (HTTP ${response.status})`;
                        log('error', failed);
                        signalUploaders();
                        return;
                    }
                    log('warn', `chunk PUT HTTP ${response.status} — will retry (${putAttempt + 1}/${CHUNK_PUT_MAX_RETRIES})`);
                } catch (err) {
                    if (putAttempt >= CHUNK_PUT_MAX_RETRIES) {
                        failed = `chunk PUT failed after ${CHUNK_PUT_MAX_RETRIES} retries: ${err instanceof Error ? err.message : String(err)}`;
                        log('error', failed);
                        signalUploaders();
                        return;
                    }
                    log('warn', `chunk PUT error (attempt ${putAttempt + 1}): ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            if (!putOk && !failed) {
                failed = `chunk PUT failed after ${CHUNK_PUT_MAX_RETRIES} retries`;
                log('error', failed);
                signalUploaders();
                return;
            }
        }
    };
    for (let i = 0; i < UPLOAD_CONCURRENCY; i++) uploadWorkers.push(uploadLoop());

    // ── Negotiate stage ───────────────────────────────────────────
    // Serialize fresh hash batches. A stalled PUT lane checks its own
    // receipts independently so it never queues behind the rest of the file.
    /** @type {Promise<void>[]} */
    const negotiations = [];
    let negotiateTail = Promise.resolve();
    const negotiate = (/** @type {WorkerChunk[]} */ fresh) => {
        if (fresh.length === 0 || failed) return;
        const run = negotiateTail.then(async () => {
            if (failed) return;
            try {
                const { response, missing } = await fetchMissing(fresh);
                if (!missing) {
                    failed = failed || `negotiate failed (HTTP ${response.status})`;
                    log('error', `negotiate failed (HTTP ${response.status})`);
                    return;
                }
                for (const c of fresh) {
                    if (missing.has(c.h)) {
                        uploadQueue.push(c);
                    } else {
                        c.reused = true;
                        reusedBytes += c.s;
                    }
                }
                log(
                    'info',
                    `negotiate: ${fresh.length} hashes → ${missing.size} missing, ${fresh.length - missing.size} dedup'd`
                );
                signalUploaders();
                progress();
            } catch (err) {
                failed = failed || `negotiate failed: ${err instanceof Error ? err.message : String(err)}`;
                log('error', `negotiate failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        });
        negotiateTail = run.catch(() => {});
        negotiations.push(run);
    };

    // ── Chunking stage (drives the other two) ────────────────────
    try {
        const chunker = new wasm.DeltaChunker();
        /** @type {WorkerChunk[]} */
        let freshBatch = [];
        let offset = 0;

        /** @param {[string, number][]} emitted */
        const onChunks = (emitted) => {
            for (const [h, s] of emitted) {
                /** @type {WorkerChunk} */
                const chunk = { h, s, offset };
                offset += s;
                chunks.push(chunk);
                if (firstByHash.has(h)) {
                    // Repeated content inside the same file: the first
                    // occurrence decides upload vs reuse; later ones are
                    // pure reuse for accounting.
                    reusedBytes += s;
                } else {
                    firstByHash.set(h, chunk);
                    freshBatch.push(chunk);
                    if (freshBatch.length >= NEGOTIATE_BATCH) {
                        negotiate(freshBatch);
                        freshBatch = [];
                    }
                }
            }
        };

        for (let read = 0; read < file.size && !failed; read += SLICE_BYTES) {
            const end = Math.min(read + SLICE_BYTES, file.size);
            // eslint-disable-next-line no-await-in-loop -- sequential by design: constant RAM
            const slice = new Uint8Array(await file.slice(read, end).arrayBuffer());
            onChunks(JSON.parse(chunker.update(slice)));
            hashedBytes = end;
            progress();
        }
        const fin = JSON.parse(chunker.finish());
        chunker.free();
        onChunks(fin.chunks);
        negotiate(freshBatch);
        const fileHash = /** @type {string} */ (fin.file_hash);
        hashedBytes = file.size;
        progress(true);
        // Log the whole-file BLAKE3 immediately so it's visible in the
        // trace regardless of whether the commit succeeds. Correlates
        // the client-side view with the server's `file_blobs.hash`.
        log('info', `hashed — blake3=${fileHash} (${chunks.length} chunks)`);

        // ── Drain: negotiations → uploads → commit ───────────────
        await Promise.all(negotiations);
        uploadsClosed = true;
        signalUploaders();
        await Promise.all(uploadWorkers);
        if (failed) {
            // Option C: report the file as failed — do NOT fallback to a plain
            // byte upload, which would restart from 0%. The main thread receives
            // a `done` with a synthetic 500 status so it marks only this file
            // as errored and moves on to the next one.
            log('error', `upload failed — skipping file, not restarting: ${failed}`);
            workerScope.postMessage({
                type: 'done',
                status: 500,
                body: { message: failed, noFallback: true },
                reusedBytes,
                uploadedBytes,
                fileHash: null,
            });
            return;
        }

        const commitBody = {
            file_hash: fileHash,
            chunks: chunks.map(({ h, s }) => ({ h, s })),
            name,
            folder_id: folderId,
            // §9 — the source mtime, epoch milliseconds. The worker already
            // holds the real `File`, so this needs no extra plumbing from
            // the main thread.
            //
            // Delta is chosen purely by size (>= 8 MiB), so without this
            // every large upload silently lost its mtime while small ones
            // kept it — a capability that depended on file size.
            //
            // `|| undefined` omits a falsy value rather than sending 0:
            // `lastModified` is 0 for a synthesised File, and 0 would be
            // refused by the server's pre-2000 floor. JSON.stringify drops
            // undefined keys, so the field simply does not appear.
            source_modified_at: file.lastModified || undefined
        };
        const commitJson = JSON.stringify(commitBody);
        for (let attempt = 0; ; attempt++) {
            phase = 'verifying';
            reportState();
            // eslint-disable-next-line no-await-in-loop -- retry loop
            let response = await resilientFetch(
                () => ({
                    url: `${BASE}/api/files/delta/commit`,
                    init: {
                        method: 'POST',
                        headers: {
                            ...buildMutHeaders(),
                            Prefer: 'respond-async'
                        },
                        body: commitJson
                    }
                }),
                'commit'
            );
            /** @type {any} */
            let body = null;
            try {
                // eslint-disable-next-line no-await-in-loop -- retry loop
                body = await response.json();
            } catch (_) {}

            if (response.status === 202 && typeof body?.job_id === 'string') {
                const jobId = body.job_id;
                log('info', `commit accepted for background verification (job=${jobId})`);
                while (response.status === 202) {
                    // Keep the main-thread liveness watchdog (STALL_MS = 20s)
                    // alive while polling fast 202 responses every 2s.
                    workerScope.postMessage({ type: 'heartbeat' });
                    // eslint-disable-next-line no-await-in-loop -- polling interval
                    await new Promise((resolve) => setTimeout(resolve, 2000));
                    // eslint-disable-next-line no-await-in-loop -- poll background commit status
                    response = await resilientFetch(
                        () => ({
                            url: `${BASE}/api/files/delta/commit/${encodeURIComponent(jobId)}`,
                            init: {
                                method: 'GET',
                                headers: currentCsrfToken ? { 'X-CSRF-Token': currentCsrfToken } : {}
                            }
                        }),
                        'commit status'
                    );
                    body = null;
                    try {
                        // eslint-disable-next-line no-await-in-loop -- parse poll response
                        body = await response.json();
                    } catch (_) {}
                }
            }

            const stillMissing = response.status === 409 && Array.isArray(body?.still_missing);
            if (stillMissing && attempt < COMMIT_RETRIES) {
                phase = 'recovering';
                reportState();
                log('warn', `commit requires ${body.still_missing.length} missing chunks; recovery ${attempt + 1}/${COMMIT_RETRIES}`);
                // GC race or a chunk we wrongly assumed claimable: upload
                // exactly what the server names and try again.
                /** @type {WorkerChunk[]} */
                const retry = [];
                for (const h of new Set(body.still_missing)) {
                    const c = firstByHash.get(h);
                    if (!c) {
                        fallback('server requested an unknown chunk');
                        return;
                    }
                    retry.push(c);
                }
                for (let start = 0; start < retry.length;) {
                    const { batch, next } = takeBatch(retry, start);
                    // eslint-disable-next-line no-await-in-loop -- bounded recovery requests
                    const put = await putBatch(batch);
                    if (!put.ok) {
                        fallback(`retry chunk PUT failed (HTTP ${put.status})`);
                        return;
                    }
                    start = next;
                }
                progress(true);
                continue;
            }

            // Conclusive: 201 created, or a real error (quota, name
            // conflict, validation). The spawner maps it to the uploaders'
            // UploadAnswer contract.
            const ok = response.status >= 200 && response.status < 300;
            if (ok) {
                // Human-friendly outcome line — the raw commit line below
                // still carries the byte counts for anyone who wants them.
                if (uploadedBytes === 0 && reusedBytes > 0) {
                    log('info', `✅ file already on server — 100% dedup, no bytes transferred (${reusedBytes.toLocaleString()} B reused, blake3=${fileHash})`);
                } else if (reusedBytes > 0) {
                    const pct = Math.round((100 * reusedBytes) / file.size);
                    log('info', `✅ committed — uploaded ${uploadedBytes.toLocaleString()} B, reused ${reusedBytes.toLocaleString()} B (${pct}% dedup, blake3=${fileHash})`);
                } else {
                    log('info', `✅ committed — uploaded ${uploadedBytes.toLocaleString()} B (no dedup, blake3=${fileHash})`);
                }
            }
            log(ok ? 'info' : 'warn', `commit HTTP ${response.status}`, {
                blake3: fileHash,
                uploadedBytes,
                reusedBytes,
                totalBytes: file.size,
                attempt,
            });
            // Include the final counters + file hash on the done envelope
            // so the orchestrator's summary is accurate even when the last
            // throttled progress() got skipped (fast dedup-heavy paths
            // complete under 150ms — progress' throttle window — so
            // reusedBytes never surfaced via a progress message).
            workerScope.postMessage({
                type: 'done',
                status: response.status,
                body,
                reusedBytes,
                uploadedBytes,
                fileHash,
            });
            return;
        }
    } catch (err) {
        fallback(err instanceof Error ? err.message : String(err));
    }
};

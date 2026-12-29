// @vitest-environment node
import { File } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const workerSource = readFileSync('static/workers/deltaWorker.js', 'utf8');

interface WorkerMessage {
	type: string;
	status?: number;
	state?: string;
	reason?: string;
	uploadedBytes?: number;
	reusedBytes?: number;
}

interface Scenario {
	sizes?: number[];
	limit?: number;
	initialMissing?: boolean;
	recovery?: string[];
	putStatus?: number;
	repeatConflict?: boolean;
	failFirstPutWithNetwork?: boolean;
	failFirstPutWith401?: boolean;
	failFirstPutWith403?: boolean;
	recheckMissing?: unknown;
	putFailures?: number[];
	retryAfter?: string;
	asyncCommitPolls?: number;
}

/** Run the shipped worker, substituting only WASM loading and the network.
 * Frame encoding, batching, recovery and progress all execute real code. */
async function runWorker({
	sizes = [4, 4, 4, 4, 4],
	limit = 16,
	initialMissing = false,
	recovery,
	putStatus = 200,
	repeatConflict = false,
	failFirstPutWithNetwork = false,
	failFirstPutWith401 = false,
	failFirstPutWith403 = false,
	recheckMissing,
	putFailures = [],
	retryAfter,
	asyncCommitPolls = 0
}: Scenario = {}) {
	const chunks = sizes.map((size, i) => [`hash-${i}`, size] as const);
	const contents = sizes.map((size, i) => new Uint8Array(size).fill(i + 1));
	const file = new File(contents, 'recovery.bin');
	const reads: number[][] = [];
	const slice = file.slice.bind(file);
	file.slice = (start = 0, end = file.size) => {
		reads.push([start, end]);
		return slice(start, end);
	};
	const negotiations: string[][] = [];
	const messages: WorkerMessage[] = [];
	const puts: { url: string; frames: number[][]; bytes: number; headers: HeadersInit }[] = [];
	const requests: string[] = [];
	const delays: number[] = [];
	let clock = Date.now();
	let commits = 0;
	let putAttempts = 0;
	const scope: {
		location: { pathname: string };
		postMessage: (message: WorkerMessage) => void;
		onmessage?: (event: { data: unknown }) => Promise<void>;
	} = {
		location: { pathname: '/cloud/workers/deltaWorker.js' },
		postMessage: (message) => {
			messages.push(message);
			if (message.type === 'refresh-auth') {
				queueMicrotask(() => {
					void scope.onmessage?.({
						data: { type: 'auth-refreshed', ok: true, csrfToken: 'fresh-csrf' }
					});
				});
			}
		}
	};

	// Fast timer shim when exercising retry backoff so tests stay sub-millisecond.
	const testSetTimeout = putFailures.length
		? (fn: () => void, ms: number) => {
				delays.push(ms);
				return setTimeout(() => {
					clock += ms;
					fn();
				}, 1);
			}
		: failFirstPutWithNetwork || failFirstPutWith401 || failFirstPutWith403 || asyncCommitPolls > 0
			? (fn: () => void) => setTimeout(fn, 1)
			: setTimeout;

	let statusPolls = 0;

	// Node's VM does not resolve the browser's absolute WASM import. Replace
	// that one expression, retaining the real loadWasm() initialization path.
	const importExpression = 'await import(WASM_GLUE_URL)';
	expect(workerSource.split(importExpression)).toHaveLength(2);
	runInNewContext(workerSource.replace(importExpression, 'await loadTestWasm(WASM_GLUE_URL)'), {
		self: scope,
		Date: putFailures.length ? { now: () => clock, parse: Date.parse } : Date,
		setInterval,
		clearInterval,
		setTimeout: testSetTimeout,
		clearTimeout,
		loadTestWasm: async (url: string) => {
			expect(url).toBe('/cloud/vendors/hash-wasm/oxicloud_hash_wasm.js');
			return {
				default: async () => {},
				DeltaChunker: class {
					update() {
						return '[]';
					}
					finish() {
						return JSON.stringify({ chunks, file_hash: 'whole-file-hash' });
					}
					free() {}
				}
			};
		},
		fetch: async (url: string, init: RequestInit) => {
			requests.push(url);
			if (url.endsWith('/negotiate')) {
				const request = JSON.parse(String(init.body)) as { chunks: { h: string }[] };
				const hashes = request.chunks.map(({ h }) => h);
				negotiations.push(hashes);
				if (negotiations.length > 1) {
					return Response.json({ missing: recheckMissing === undefined ? hashes : recheckMissing });
				}
				return Response.json({ missing: initialMissing ? hashes : [] });
			}
			if (url.endsWith('/chunks')) {
				putAttempts++;
				const status = putFailures[putAttempts - 1];
				if (status) {
					return new Response(null, {
						status,
						headers: retryAfter ? { 'Retry-After': retryAfter } : {}
					});
				}
				if (failFirstPutWithNetwork && putAttempts === 1) {
					throw new TypeError('Failed to fetch');
				}
				if (failFirstPutWithNetwork && putAttempts === 2) {
					return new Response(null, { status: 503 });
				}
				if (failFirstPutWith401 && putAttempts === 1) {
					return new Response(null, { status: 401 });
				}
				if (failFirstPutWith403 && putAttempts === 1) {
					return new Response(null, { status: 403 });
				}
				const wire = init.body as Uint8Array;
				const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
				const frames: number[][] = [];
				for (let offset = 0; offset < wire.byteLength; ) {
					const length = view.getUint32(offset, false);
					offset += 4;
					expect(offset + length).toBeLessThanOrEqual(wire.byteLength);
					frames.push(Array.from(wire.subarray(offset, offset + length)));
					offset += length;
				}
				puts.push({ url, frames, bytes: wire.byteLength, headers: init.headers ?? {} });
				return new Response(null, { status: putStatus });
			}
			if (url.endsWith('/commit')) {
				expect(new Headers(init.headers).get('Prefer')).toBe('respond-async');
				commits++;
				if (asyncCommitPolls > 0 && statusPolls === 0) {
					return Response.json({ job_id: 'job-123', status: 'pending' }, { status: 202 });
				}
				if ((!initialMissing && commits === 1) || repeatConflict) {
					return Response.json(
						{ still_missing: recovery ?? chunks.map(([h]) => h) },
						{ status: 409 }
					);
				}
				return Response.json({}, { status: 201 });
			}
			if (url.endsWith('/commit/job-123')) {
				statusPolls++;
				if (statusPolls <= asyncCommitPolls) {
					return Response.json({ job_id: 'job-123', status: 'pending' }, { status: 202 });
				}
				if (recovery) {
					return Response.json({ still_missing: recovery }, { status: 409 });
				}
				return Response.json({}, { status: 201 });
			}
			throw new Error(`Unexpected request: ${url}`);
		}
	});
	await scope.onmessage!({
		data: { file, folderId: 'folder', name: file.name, csrfToken: 'csrf', uploadBatchBytes: limit }
	});
	return { puts, messages, commits, requests, contents, delays, reads, negotiations, putAttempts };
}

describe('delta worker request bounds', () => {
	// Production recovered missing chunks at 99%, then a 502 followed by
	// repeated 429s kept the connection banner up and restarted the limiter.
	it.each(['75', undefined])('respects recovery cooldown (Retry-After %s)', async (retryAfter) => {
		const { messages, delays, puts, commits } = await runWorker({
			sizes: [4],
			putFailures: [502, 429, 429],
			retryAfter
		});
		const states = messages.filter((m) => m.type === 'status').map((m) => m.state);
		expect(states).toEqual([
			'verifying',
			'recovering',
			'waiting_server',
			'rate_limited',
			'recovering',
			'rate_limited',
			'recovering',
			'verifying'
		]);
		const wait = retryAfter ? 75_000 : 61_000;
		expect(delays).toEqual([2000, wait, wait]);
		expect(puts).toHaveLength(1);
		expect(commits).toBe(2);
		expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201 });
	});

	// A poll can return 409 after a long verification. Recovered bytes used
	// to count as both uploaded and saved, inflating the final dedup report.
	it('recovers a background conflict without double counting reused bytes', async () => {
		const { messages, commits, puts } = await runWorker({
			asyncCommitPolls: 2,
			recovery: ['hash-3', 'hash-3'],
			putFailures: [502, 429],
			retryAfter: '60'
		});
		expect(commits).toBe(2);
		expect(puts).toHaveLength(1);
		expect(puts[0].frames).toEqual([[4, 4, 4, 4]]);
		expect(messages.at(-1)).toMatchObject({
			type: 'done',
			status: 201,
			uploadedBytes: 4,
			reusedBytes: 16
		});
	});

	it.each([true, false])(
		'accounts for frame headers during initialMissing=%s uploads',
		async (initialMissing) => {
			const { puts, messages, contents, commits, requests } = await runWorker({ initialMissing });
			// Independent PUTs may finish in any order. The commit manifest sets file order.
			expect(puts.map((p) => p.bytes).sort((a, b) => a - b)).toEqual([8, 16, 16]);
			const frames = puts.flatMap((p) => p.frames).sort((a, b) => a[0] - b[0]);
			expect(frames).toEqual(contents.map((c) => Array.from(c)));
			expect(puts.every((p) => p.url === '/cloud/api/files/delta/chunks')).toBe(true);
			expect(puts.every((p) => new Headers(p.headers).get('X-CSRF-Token') === 'csrf')).toBe(true);
			expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201, uploadedBytes: 20 });
			expect(commits).toBe(initialMissing ? 1 : 2);
			expect(requests.at(-1)).toBe('/cloud/api/files/delta/commit');
		}
	);

	it('recovers only requested chunks, once each, in bounded requests', async () => {
		const { puts, messages } = await runWorker({
			recovery: ['hash-4', 'hash-0', 'hash-4', 'hash-2']
		});
		expect(puts.map((p) => p.bytes)).toEqual([16, 8]);
		expect(puts.flatMap((p) => p.frames)).toEqual([
			[5, 5, 5, 5],
			[1, 1, 1, 1],
			[3, 3, 3, 3]
		]);
		expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201, uploadedBytes: 12 });
	});

	it.each([true, false])(
		'sends an oversized indivisible chunk alone (%s)',
		async (initialMissing) => {
			const { puts, messages } = await runWorker({ sizes: [20, 4, 4], initialMissing });
			expect(puts.map((p) => p.bytes)).toEqual([24, 16]);
			expect(puts[0].frames).toHaveLength(1);
			expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201 });
		}
	);

	it('stops recovery when a PUT is rejected, without recommitting', async () => {
		const { puts, messages, commits } = await runWorker({ putStatus: 413 });
		expect(puts).toHaveLength(1);
		expect(commits).toBe(1);
		expect(messages.at(-1)).toEqual({
			type: 'fallback',
			reason: 'retry chunk PUT failed (HTTP 413)'
		});
	});

	it('validates every requested hash before sending recovery bytes', async () => {
		const { puts, messages, commits } = await runWorker({ recovery: ['hash-0', 'unknown'] });
		expect(puts).toHaveLength(0);
		expect(commits).toBe(1);
		expect(messages.at(-1)).toMatchObject({
			type: 'fallback',
			reason: 'server requested an unknown chunk'
		});
	});

	it('keeps the existing two-recovery-attempt limit', async () => {
		const { puts, messages, commits } = await runWorker({ repeatConflict: true });
		expect(commits).toBe(3);
		expect(puts.map((p) => p.bytes)).toEqual([16, 16, 8, 16, 16, 8]);
		// The same recovery bytes must not push the reported transfer past file size.
		expect(messages.at(-1)).toMatchObject({
			type: 'done',
			status: 409,
			uploadedBytes: 20,
			reusedBytes: 0
		});
	});

	it('does not PUT an empty recovery request', async () => {
		const { puts, messages, commits } = await runWorker({ recovery: [] });
		expect(puts).toHaveLength(0);
		expect(commits).toBe(2);
		expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201 });
	});

	it('uses the default budget for a non-finite override', async () => {
		const { puts } = await runWorker({
			sizes: [13 * 1024 * 1024, 13 * 1024 * 1024],
			limit: Infinity
		});
		expect(puts.map((p) => p.bytes)).toEqual([13 * 1024 * 1024 + 4, 13 * 1024 * 1024 + 4]);
	});

	it('pauses on network drop / 503 and resumes without restarting from 0%', async () => {
		const { puts, messages } = await runWorker({
			initialMissing: true,
			failFirstPutWithNetwork: true
		});
		const statuses = messages.filter((m) => m.type === 'status').map((m) => m.state);
		expect(statuses).toEqual(['waiting_network', 'waiting_server', 'uploading', 'verifying']);
		// The interrupted two-frame PUT splits. The parallel 503 retains its original batch.
		expect(puts.map((p) => p.bytes).sort((a, b) => a - b)).toEqual([8, 8, 8, 16]);
		expect(puts.flatMap((p) => p.frames.map((f) => f[0])).sort()).toEqual([1, 2, 3, 4, 5]);
		expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201, uploadedBytes: 20 });
	});

	it('refreshes expired auth on 401 and retries with updated CSRF token', async () => {
		const { puts, messages } = await runWorker({
			initialMissing: true,
			failFirstPutWith401: true
		});
		expect(messages.some((m) => m.type === 'refresh-auth')).toBe(true);
		expect(puts.some((p) => new Headers(p.headers).get('X-CSRF-Token') === 'fresh-csrf')).toBe(
			true
		);
		expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201, uploadedBytes: 20 });
	});

	it('refreshes rotated CSRF token on 403 without abandoning upload', async () => {
		const { puts, messages } = await runWorker({
			initialMissing: true,
			failFirstPutWith403: true
		});
		expect(messages.some((m) => m.type === 'refresh-auth')).toBe(true);
		expect(puts.some((p) => new Headers(p.headers).get('X-CSRF-Token') === 'fresh-csrf')).toBe(
			true
		);
		expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201, uploadedBytes: 20 });
	});

	it('emits heartbeats while polling 202 background commit jobs so stall watchdog never fires', async () => {
		const { messages, requests } = await runWorker({
			initialMissing: true,
			asyncCommitPolls: 3
		});
		const heartbeats = messages.filter((m) => m.type === 'heartbeat').length;
		expect(heartbeats).toBeGreaterThanOrEqual(4);
		expect(requests.filter((u) => u.endsWith('/commit/job-123'))).toHaveLength(4);
		expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201, uploadedBytes: 20 });
	});

	// On large ZIPs the worker used one File read per chunk even within a contiguous PUT.
	it('reads only adjacent ranges together and skips gaps without changing frame order', async () => {
		const { reads, puts, negotiations } = await runWorker({
			limit: 64,
			recovery: ['hash-0', 'hash-1', 'hash-3', 'hash-4']
		});
		expect(reads).toEqual([
			[0, 20],
			[0, 8],
			[12, 20]
		]);
		expect(puts[0].frames.map((frame) => frame[0])).toEqual([1, 2, 4, 5]);
		expect(negotiations).toHaveLength(1);
	});

	// A proxy can return 499 after the server stored the PUT. Replaying the
	// full body wastes bandwidth even though the server has receipts for it.
	it.each([408, 499, 504, 524])('checks only the interrupted PUT after HTTP %i', async (status) => {
		const { puts, negotiations, messages, putAttempts, delays } = await runWorker({
			initialMissing: true,
			putFailures: [status],
			recheckMissing: []
		});
		expect(delays).toEqual([2000]);
		expect(negotiations[1]).toEqual(['hash-0', 'hash-1']);
		expect(putAttempts).toBe(3);
		expect(puts).toHaveLength(2);
		expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201, uploadedBytes: 20 });
	});

	// A lost acknowledgement can also occur during 409 recovery at 99%.
	it.each([true, false])(
		'replays just the unconfirmed frames (initialMissing=%s)',
		async (initialMissing) => {
			const { puts, messages, commits } = await runWorker({
				initialMissing,
				limit: 40,
				putFailures: [499],
				recheckMissing: ['hash-3', 'hash-1']
			});
			expect(puts.flatMap((p) => p.frames.map((f) => f[0]))).toEqual([2, 4]);
			expect(commits).toBe(initialMissing ? 1 : 2);
			expect(messages.at(-1)).toMatchObject({
				type: 'done',
				status: 201,
				uploadedBytes: 20,
				reusedBytes: 0
			});
		}
	);

	// Retrying an equally large timed-out request kept hitting the same proxy limit.
	it('retries missing frames in smaller bounded requests after a disconnect', async () => {
		const { puts, messages, delays } = await runWorker({
			initialMissing: true,
			sizes: [4, 4, 4, 4],
			limit: 32,
			putFailures: [499, 499]
		});
		expect(delays).toEqual([2000, 4000]);
		expect(puts.every((p) => p.bytes <= 16)).toBe(true);
		expect(puts.flatMap((p) => p.frames.map((f) => f[0]))).toEqual([1, 2, 3, 4]);
		expect(messages.at(-1)).toMatchObject({ type: 'done', status: 201, uploadedBytes: 16 });
	});

	// A malformed missing list used to count the entire request as already stored.
	it.each([{ missing: null }, { missing: ['unknown'] }])(
		'rejects malformed negotiation on retry (%j)',
		async ({ missing }) => {
			const { messages, commits } = await runWorker({
				limit: 40,
				putFailures: [499],
				recheckMissing: missing
			});
			expect(commits).toBe(1);
			expect(messages.at(-1)?.type).toBe('fallback');
		}
	);
});

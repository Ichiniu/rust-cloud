/**
 * Resumable multi-lane Range downloader for large files (>= 100 MiB).
 *
 * Uses the browser's File System Access API (`showSaveFilePicker`) to stream
 * 8 MiB byte ranges across 3 parallel connections directly to disk with bounded
 * RAM (~48 MiB ceiling). Survives Cloudflare 100 s timeouts, transient gateway
 * errors, network drops (offline wait), and access-token expiry (via `apiFetch`).
 *
 * Falls back cleanly to native `<a download>` when `showSaveFilePicker` is
 * unavailable (Firefox/Safari or non-gesture callers).
 */
import log from 'loglevel';
import { apiFetch } from '$lib/api/client';

const downloadLog = log.getLogger('oxi:download');
downloadLog.setDefaultLevel('info');

/** Minimum file size to engage 3-lane chunked Range download (100 MiB). */
export const CHUNKED_DOWNLOAD_MIN_SIZE = 100 * 1024 * 1024;
/** Each Range request stays well under Cloudflare's 100 MiB & 100 s limits. */
export const DOWNLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
/** Parallel Range lanes — matches delta upload concurrency. */
const DOWNLOAD_CONCURRENCY = 3;
/** Cap out-of-order completed buffers in RAM (~48 MiB max). */
const MAX_BUFFERED_CHUNKS = 6;
/** Maximum offline/transient wait per chunk before failing (12 hours). */
const MAX_NETWORK_WAIT_MS = 12 * 60 * 60 * 1000;
const RETRYABLE_STATUSES = new Set([408, 429, 499, 500, 502, 503, 504, 520, 521, 522, 523, 524]);

interface SaveFileWritable {
	write(data: Uint8Array): Promise<void>;
	close(): Promise<void>;
	abort(): Promise<void>;
}

interface SaveFileHandle {
	createWritable(): Promise<SaveFileWritable>;
}

type ShowSaveFilePickerFn = (options?: { suggestedName?: string }) => Promise<SaveFileHandle>;

export type ChunkedDownloadOutcome = 'completed' | 'cancelled' | 'fallback';

export interface ChunkedDownloadCallbacks {
	signal?: AbortSignal;
	onStarted?: () => void;
	onProgress?: (downloadedBytes: number, totalBytes: number) => void;
	onStatus?: (state: 'downloading' | 'waiting_network') => void;
	/** Injectable for unit tests; defaults to `apiFetch`. */
	fetchFn?: typeof apiFetch;
	/** Injectable for unit tests; defaults to `window.showSaveFilePicker`. */
	pickerFn?: ShowSaveFilePickerFn;
	/** Injectable chunk size override for tests; defaults to 8 MiB. */
	chunkBytes?: number;
	/** Injectable base retry backoff (ms) for tests; defaults to 2000 ms. */
	retryDelayMs?: number;
}

function getSaveFilePicker(custom?: ShowSaveFilePickerFn): ShowSaveFilePickerFn | null {
	if (custom) return custom;
	if (typeof window === 'undefined') return null;
	const picker = (window as unknown as { showSaveFilePicker?: ShowSaveFilePickerFn })
		.showSaveFilePicker;
	return typeof picker === 'function' ? picker.bind(window) : null;
}

/** True when this browser can pick a save handle and stream ranges directly to disk. */
export function canUseChunkedDownload(): boolean {
	return getSaveFilePicker() !== null;
}

/** True when the file is large enough to benefit from resumable 3-lane Range download. */
export function shouldUseChunkedDownload(sizeBytes: number | undefined | null): boolean {
	return (
		typeof sizeBytes === 'number' &&
		sizeBytes >= CHUNKED_DOWNLOAD_MIN_SIZE &&
		canUseChunkedDownload()
	);
}

function waitForOnlineOrDelay(
	attempt: number,
	signal?: AbortSignal,
	baseDelayMs = 2_000
): Promise<void> {
	const delayMs = Math.min(15_000, baseDelayMs * 2 ** Math.min(attempt, 3));
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		let settled = false;
		let timer: ReturnType<typeof setTimeout>;
		const done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
			signal?.removeEventListener('abort', onAbort);
			resolve();
		};
		const onOnline = () => {
			clearTimeout(timer);
			timer = setTimeout(done, 500);
		};
		const onAbort = () => done();
		timer = setTimeout(done, delayMs);
		if (
			typeof window !== 'undefined' &&
			typeof navigator !== 'undefined' &&
			navigator.onLine === false
		) {
			window.addEventListener('online', onOnline, { once: true });
		}
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * Download `fileId` in 8 MiB Range chunks using 3 parallel lanes directly into
 * a user-chosen disk handle. Must be invoked directly from a user-gesture click
 * handler before any `await` so `showSaveFilePicker()` preserves activation.
 */
export async function tryChunkedDownload(
	fileId: string,
	fileName: string,
	fileSize: number,
	shareId?: string | null,
	callbacks: ChunkedDownloadCallbacks = {}
): Promise<ChunkedDownloadOutcome> {
	const {
		signal,
		onStarted,
		onProgress,
		onStatus,
		fetchFn = apiFetch,
		pickerFn,
		chunkBytes = DOWNLOAD_CHUNK_BYTES,
		retryDelayMs = 2_000
	} = callbacks;

	if (!Number.isFinite(fileSize) || fileSize <= 0) return 'fallback';
	const picker = getSaveFilePicker(pickerFn);
	if (!picker) return 'fallback';

	let handle: SaveFileHandle;
	try {
		handle = await picker({ suggestedName: fileName });
	} catch (err) {
		const name = (err as { name?: string } | null)?.name;
		if (name === 'AbortError') return 'cancelled';
		downloadLog.warn(
			'showSaveFilePicker unavailable/rejected — falling back to native download',
			err
		);
		return 'fallback';
	}

	if (signal?.aborted) return 'cancelled';

	const writable = await handle.createWritable();
	onStarted?.();
	const apiPath = shareId
		? `/api/files/${encodeURIComponent(fileId)}?share=${encodeURIComponent(shareId)}`
		: `/api/files/${encodeURIComponent(fileId)}`;

	const totalChunks = Math.ceil(fileSize / chunkBytes);
	const completed = new Map<number, Uint8Array>();
	let nextToFetch = 0;
	let nextToWrite = 0;
	let downloadedBytes = 0;
	let expectedEtag: string | null = null;
	let fatalError: unknown = null;
	let waitingCount = 0;

	const wakeWriters: (() => void)[] = [];
	const wakeWorkers: (() => void)[] = [];
	const signalWriters = () => {
		while (wakeWriters.length > 0) wakeWriters.pop()?.();
	};
	const signalWorkers = () => {
		while (wakeWorkers.length > 0) wakeWorkers.pop()?.();
	};

	const setLaneWaiting = (isWaiting: boolean) => {
		const before = waitingCount > 0;
		waitingCount = Math.max(0, waitingCount + (isWaiting ? 1 : -1));
		const after = waitingCount > 0;
		if (before !== after) {
			onStatus?.(after ? 'waiting_network' : 'downloading');
		}
	};

	const fetchChunkWithRetry = async (chunkIdx: number): Promise<Uint8Array> => {
		const start = chunkIdx * chunkBytes;
		const end = Math.min(fileSize - 1, start + chunkBytes - 1);
		const expectedLen = end - start + 1;
		const firstFailureAt = Date.now();
		let laneWaiting = false;

		try {
			for (let attempt = 0; ; attempt++) {
				if (signal?.aborted || fatalError) {
					throw signal?.reason ?? new DOMException('Aborted', 'AbortError');
				}

				let res: Response;
				try {
					res = await fetchFn(apiPath, {
						method: 'GET',
						credentials: 'same-origin',
						headers: { Range: `bytes=${start}-${end}` },
						signal
					});
				} catch (err) {
					if (signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError')
						throw err;
					if (Date.now() - firstFailureAt >= MAX_NETWORK_WAIT_MS) throw err;
					if (!laneWaiting) {
						laneWaiting = true;
						setLaneWaiting(true);
					}
					await waitForOnlineOrDelay(attempt, signal, retryDelayMs);
					continue;
				}

				if (res.status === 429) {
					if (Date.now() - firstFailureAt >= MAX_NETWORK_WAIT_MS) {
						throw new Error(`HTTP 429 rate limited during download`);
					}
					const retryAfterRaw = res.headers?.get?.('Retry-After');
					const retryAfterSecs = retryAfterRaw ? Number.parseInt(retryAfterRaw, 10) : NaN;
					const delayMs =
						Number.isFinite(retryAfterSecs) && retryAfterSecs > 0
							? Math.min(30_000, retryAfterSecs * 1000)
							: Math.min(10_000, 1_500 * (attempt + 1));
					await new Promise((resolve) => setTimeout(resolve, delayMs));
					continue;
				}

				if (RETRYABLE_STATUSES.has(res.status)) {
					if (Date.now() - firstFailureAt >= MAX_NETWORK_WAIT_MS) {
						throw new Error(`Download failed with HTTP ${res.status}`);
					}
					if (!laneWaiting) {
						laneWaiting = true;
						setLaneWaiting(true);
					}
					await waitForOnlineOrDelay(attempt, signal, retryDelayMs);
					continue;
				}

				if (res.status === 200 && totalChunks > 1) {
					throw new Error('Server ignored Range request while downloading multi-chunk file');
				}
				if (res.status !== 206 && res.status !== 200) {
					throw new Error(`Download chunk ${chunkIdx} failed (HTTP ${res.status})`);
				}

				if (
					res.status === 206 &&
					res.headers.get('Content-Range')?.toLowerCase() !== `bytes ${start}-${end}/${fileSize}`
				) {
					throw new Error('Server returned an unexpected byte range during download');
				}
				const etag = res.headers.get('etag');
				if (totalChunks > 1 && (!etag || !/^"[^"]*"$/.test(etag))) {
					throw new Error('Missing strong ETag for multi-range download');
				}
				if (etag) {
					if (expectedEtag === null) expectedEtag = etag;
					else if (etag !== expectedEtag) {
						throw new Error('File changed on server during download');
					}
				}

				let buf: Uint8Array;
				try {
					buf = new Uint8Array(await res.arrayBuffer());
				} catch (err) {
					if (signal?.aborted) throw err;
					if (Date.now() - firstFailureAt >= MAX_NETWORK_WAIT_MS) throw err;
					if (!laneWaiting) {
						laneWaiting = true;
						setLaneWaiting(true);
					}
					await waitForOnlineOrDelay(attempt, signal, retryDelayMs);
					continue;
				}

				if (buf.byteLength !== expectedLen) {
					if (Date.now() - firstFailureAt >= MAX_NETWORK_WAIT_MS) {
						throw new Error(
							`Truncated chunk ${chunkIdx}: expected ${expectedLen} bytes, got ${buf.byteLength}`
						);
					}
					if (!laneWaiting) {
						laneWaiting = true;
						setLaneWaiting(true);
					}
					await waitForOnlineOrDelay(attempt, signal, retryDelayMs);
					continue;
				}

				return buf;
			}
		} finally {
			if (laneWaiting) setLaneWaiting(false);
		}
	};

	const awaitSignalOrNotify = (queue: (() => void)[]): Promise<void> =>
		new Promise<void>((resolve) => {
			if (signal?.aborted || fatalError) {
				resolve();
				return;
			}
			const onWake = () => {
				signal?.removeEventListener('abort', onWake);
				resolve();
			};
			queue.push(onWake);
			signal?.addEventListener('abort', onWake, { once: true });
		});

	const writerLoop = async () => {
		while (nextToWrite < totalChunks && !fatalError && !signal?.aborted) {
			const buf = completed.get(nextToWrite);
			if (!buf) {
				await awaitSignalOrNotify(wakeWriters);
				continue;
			}
			completed.delete(nextToWrite);
			await writable.write(buf);
			nextToWrite++;
			signalWorkers();
		}
	};

	const laneLoop = async () => {
		while (!fatalError && !signal?.aborted) {
			while (
				nextToFetch < totalChunks &&
				nextToFetch - nextToWrite >= MAX_BUFFERED_CHUNKS &&
				!fatalError &&
				!signal?.aborted
			) {
				await awaitSignalOrNotify(wakeWorkers);
			}
			if (fatalError || signal?.aborted) return;
			if (nextToFetch >= totalChunks) return;

			const idx = nextToFetch++;
			const buf = await fetchChunkWithRetry(idx);
			if (fatalError || signal?.aborted) return;
			completed.set(idx, buf);
			downloadedBytes += buf.byteLength;
			onProgress?.(downloadedBytes, fileSize);
			signalWriters();
		}
	};

	const writerPromise = writerLoop().catch((err) => {
		if (!fatalError) fatalError = err;
		signalWorkers();
		throw err;
	});

	const lanePromises = Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, totalChunks) }, () =>
		laneLoop().catch((err) => {
			if (!fatalError) fatalError = err;
			signalWriters();
			signalWorkers();
			throw err;
		})
	);

	try {
		await Promise.all([writerPromise, ...lanePromises]);
		if (signal?.aborted) {
			await writable.abort().catch(() => {});
			return 'cancelled';
		}
		if (fatalError) throw fatalError;
		await writable.close();
		return 'completed';
	} catch (err) {
		await writable.abort().catch(() => {});
		if (signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
			return 'cancelled';
		}
		throw err;
	}
}

import { describe, expect, it, vi } from 'vitest';
import { tryChunkedDownload } from './chunkedDownload';
import type { apiFetch } from '$lib/api/client';

function makePayload(size: number): Uint8Array {
	const out = new Uint8Array(size);
	for (let i = 0; i < size; i++) out[i] = (i * 31 + 7) & 0xff;
	return out;
}

describe('tryChunkedDownload (3-lane resumable Range downloader)', () => {
	it('streams parallel out-of-order range chunks sequentially to disk and retries 503', async () => {
		const payload = makePayload(25);
		const written: Uint8Array[] = [];
		let closed = false;
		let aborted = false;
		let chunk0Calls = 0;
		let started = 0;

		const pickerFn = vi.fn(async () => ({
			createWritable: async () => ({
				write: async (data: Uint8Array) => {
					written.push(new Uint8Array(data));
				},
				close: async () => {
					closed = true;
				},
				abort: async () => {
					aborted = true;
				}
			})
		}));

		const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			const range = new Headers(init?.headers).get('Range')!;
			const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
			const start = Number(s);
			const end = Number(e);
			// Simulate lane 0 transiently hitting 503 and responding slower than lane 1.
			if (start === 0) {
				chunk0Calls++;
				if (chunk0Calls === 1) {
					return new Response(null, { status: 503 });
				}
				await new Promise((r) => setTimeout(r, 15));
			}
			const slice = payload.subarray(start, end + 1);
			return new Response(slice, {
				status: 206,
				headers: {
					ETag: '"etag-v1"',
					'Content-Range': `bytes ${start}-${end}/${payload.length}`
				}
			});
		}) as unknown as typeof apiFetch;

		const progressCalls: number[] = [];
		const statuses: string[] = [];
		const outcome = await tryChunkedDownload('f1', 'large.zip', payload.length, null, {
			chunkBytes: 10,
			retryDelayMs: 1,
			pickerFn,
			fetchFn,
			onStarted: () => started++,
			onProgress: (dl) => progressCalls.push(dl),
			onStatus: (st) => statuses.push(st)
		});

		expect(outcome).toBe('completed');
		expect(started).toBe(1);
		expect(closed).toBe(true);
		expect(aborted).toBe(false);
		expect(statuses).toContain('waiting_network');
		expect(statuses.at(-1)).toBe('downloading');
		expect(progressCalls.at(-1)).toBe(payload.length);

		const reassembled = new Uint8Array(written.reduce((acc, b) => acc + b.byteLength, 0));
		let at = 0;
		for (const part of written) {
			reassembled.set(part, at);
			at += part.byteLength;
		}
		expect(reassembled).toEqual(payload);
	});

	it('returns cancelled when the user closes the Save As dialog', async () => {
		const pickerFn = vi.fn(async () => {
			throw new DOMException('User cancelled', 'AbortError');
		});
		const outcome = await tryChunkedDownload('f1', 'large.zip', 100, null, {
			chunkBytes: 10,
			pickerFn
		});
		expect(outcome).toBe('cancelled');
	});

	it('aborts writable and throws when the server swaps the file ETag mid-download', async () => {
		let aborted = false;
		const pickerFn = vi.fn(async () => ({
			createWritable: async () => ({
				write: async () => {},
				close: async () => {},
				abort: async () => {
					aborted = true;
				}
			})
		}));
		const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			const range = new Headers(init?.headers).get('Range')!;
			const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
			const start = Number(s);
			const end = Number(e);
			return new Response(new Uint8Array(end - start + 1), {
				status: 206,
				headers: { ETag: start === 0 ? '"v1"' : '"v2"' }
			});
		}) as unknown as typeof apiFetch;

		await expect(
			tryChunkedDownload('f1', 'large.zip', 20, null, {
				chunkBytes: 10,
				pickerFn,
				fetchFn
			})
		).rejects.toThrow(/changed on server/i);
		expect(aborted).toBe(true);
	});
});

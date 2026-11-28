import { formatBytes, formatDuration } from './format';

const MIN_SAMPLE_MS = 400;
const EMA_ALPHA = 0.35;

/**
 * Tracks real network upload speed (bytes/sec) and remaining time (ETA) across
 * a single-file or multi-file upload batch. Uses an exponential moving average
 * over confirmed outbound wire bytes and pauses its clock while offline so
 * temporary disconnects never drag down the reported throughput.
 */
export class UploadSpeedTracker {
	readonly #totalBatchBytes: number;
	readonly #wireByFile = new Map<number, number>();
	readonly #accountedByFile = new Map<number, number>();
	readonly #now: () => number;

	#lastSampleAt: number;
	#pendingWire = 0;
	#emaBps: number | null = null;
	#paused = false;

	constructor(totalBatchBytes: number, now: () => number = () => Date.now()) {
		this.#totalBatchBytes = Math.max(0, totalBatchBytes);
		this.#now = now;
		this.#lastSampleAt = now();
	}

	/**
	 * Record byte progress for lane/file `fileIndex`.
	 * `wireBytes` is outbound network bytes sent; `accountedBytes` includes
	 * deduplicated/reused bytes for accurate remaining-time calculation.
	 */
	update(fileIndex: number, wireBytes: number, accountedBytes: number): void {
		const prevWire = this.#wireByFile.get(fileIndex) ?? 0;
		const cleanWire = Math.max(0, wireBytes);
		const cleanAccounted = Math.max(0, accountedBytes);
		this.#wireByFile.set(fileIndex, cleanWire);
		this.#accountedByFile.set(fileIndex, cleanAccounted);

		if (this.#paused) return;

		const deltaWire = Math.max(0, cleanWire - prevWire);
		if (deltaWire <= 0) return;

		this.#pendingWire += deltaWire;
		const t = this.#now();
		const elapsedMs = t - this.#lastSampleAt;
		if (elapsedMs < MIN_SAMPLE_MS) return;

		const instBps = (this.#pendingWire * 1000) / elapsedMs;
		this.#emaBps =
			this.#emaBps === null ? instBps : EMA_ALPHA * instBps + (1 - EMA_ALPHA) * this.#emaBps;
		this.#pendingWire = 0;
		this.#lastSampleAt = t;
	}

	/** Mark a file as finished so its size counts toward remaining-byte ETA in multi-file batches. */
	completeFile(fileIndex: number, fileSize: number): void {
		this.#accountedByFile.set(fileIndex, Math.max(0, fileSize));
	}

	/** Reset a file's counters when an attempt restarts from 0%. */
	resetFile(fileIndex: number): void {
		this.#wireByFile.set(fileIndex, 0);
		this.#accountedByFile.set(fileIndex, 0);
	}

	/** Freeze speed sampling while waiting for a dropped connection to recover. */
	pause(): void {
		this.#paused = true;
		this.#pendingWire = 0;
	}

	/** Reset the sampling clock when connectivity returns. */
	resume(): void {
		if (!this.#paused) return;
		this.#paused = false;
		this.#pendingWire = 0;
		this.#lastSampleAt = this.#now();
	}

	/** Current smoothed upload speed in bytes/sec, or `null` before the first sample window. */
	get bytesPerSec(): number | null {
		return this.#emaBps;
	}

	/** Formatted speed and ETA string (e.g. `2.5 MB/s · ~5m 12s`), or `null` when unavailable. */
	summary(): string | null {
		if (this.#paused || this.#emaBps === null || this.#emaBps <= 0) return null;
		let totalAccounted = 0;
		for (const v of this.#accountedByFile.values()) totalAccounted += v;
		const remaining = Math.max(0, this.#totalBatchBytes - totalAccounted);
		const speedLabel = `${formatBytes(this.#emaBps)}/s`;
		if (remaining === 0) return speedLabel;
		const etaSecs = remaining / this.#emaBps;
		return `${speedLabel} · ~${formatDuration(etaSecs)}`;
	}
}

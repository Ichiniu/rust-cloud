import { describe, expect, it } from 'vitest';
import { UploadSpeedTracker } from './uploadSpeed';

describe('UploadSpeedTracker', () => {
	it('suppresses speed before the minimum sampling window elapses', () => {
		let now = 1000;
		const tracker = new UploadSpeedTracker(10 * 1024 * 1024, () => now);
		now += 100;
		tracker.update(0, 1024 * 1024, 1024 * 1024);
		expect(tracker.summary()).toBeNull();
	});

	it('computes real upload speed and ETA from wire bytes and remaining accounted bytes', () => {
		let now = 0;
		const MB = 1024 * 1024;
		const tracker = new UploadSpeedTracker(10 * MB, () => now);

		// 2 MB sent in 1s -> 2.0 MB/s; 8 MB remaining (including 1 MB dedup) -> ~4s ETA.
		now = 1000;
		tracker.update(0, 2 * MB, 3 * MB);
		expect(tracker.bytesPerSec).toBeCloseTo(2 * MB, -2);
		expect(tracker.summary()).toBe('2.0 MB/s · ~4s');
	});

	it('freezes speed during offline pause and resets clock on resume', () => {
		let now = 0;
		const MB = 1024 * 1024;
		const tracker = new UploadSpeedTracker(20 * MB, () => now);

		now = 1000;
		tracker.update(0, 4 * MB, 4 * MB);
		expect(tracker.bytesPerSec).toBeCloseTo(4 * MB, -2);

		tracker.pause();
		expect(tracker.summary()).toBeNull();

		// 10 minutes offline — must not drag down speed on resume.
		now += 600_000;
		tracker.resume();

		now += 1000;
		tracker.update(0, 8 * MB, 8 * MB);
		// Both samples were 4 MB/s -> EMA remains 4 MB/s.
		expect(tracker.bytesPerSec).toBeCloseTo(4 * MB, -2);
		expect(tracker.summary()).toBe('4.0 MB/s · ~3s');
	});

	it('keeps wire delta non-negative when a file restarts', () => {
		let now = 0;
		const MB = 1024 * 1024;
		const tracker = new UploadSpeedTracker(10 * MB, () => now);

		now = 1000;
		tracker.update(0, 2 * MB, 2 * MB);
		tracker.resetFile(0);

		now = 2000;
		tracker.update(0, 2 * MB, 2 * MB);
		expect(tracker.bytesPerSec).toBeCloseTo(2 * MB, -2);
	});

	it('excludes finished files from remaining-byte ETA via completeFile', () => {
		let now = 0;
		const MB = 1024 * 1024;
		const tracker = new UploadSpeedTracker(10 * MB, () => now);

		// File 0 (5 MB) finished instantly (dedup), File 1 sends 2 MB in 1s -> 3 MB left -> ~2s ETA.
		tracker.completeFile(0, 5 * MB);
		now = 1000;
		tracker.update(1, 2 * MB, 2 * MB);
		expect(tracker.summary()).toBe('2.0 MB/s · ~2s');
	});
});

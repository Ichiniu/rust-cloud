import { describe, expect, it } from 'vitest';
import { formatBytes, formatDuration } from './format';

describe('formatBytes', () => {
	it('formats zero', () => {
		expect(formatBytes(0)).toBe('0 B');
	});

	it('formats bytes without decimals', () => {
		expect(formatBytes(512)).toBe('512 B');
	});

	it('formats kilobytes and megabytes', () => {
		expect(formatBytes(1024)).toBe('1.0 KB');
		expect(formatBytes(1536)).toBe('1.5 KB');
		expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
	});

	it('handles invalid input', () => {
		expect(formatBytes(-1)).toBe('—');
		expect(formatBytes(NaN)).toBe('—');
	});
});

describe('formatDuration', () => {
	it('formats seconds, minutes, and hours compactly', () => {
		expect(formatDuration(0)).toBe('—');
		expect(formatDuration(42)).toBe('42s');
		expect(formatDuration(120)).toBe('2m');
		expect(formatDuration(312)).toBe('5m 12s');
		expect(formatDuration(8100)).toBe('2h 15m');
		expect(formatDuration(7200)).toBe('2h');
	});
});

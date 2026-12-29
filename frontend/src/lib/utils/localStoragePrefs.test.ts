import { expect, it, vi } from 'vitest';
import { ensureActiveUser, readPreference, writePreference } from './localStoragePrefs';
import { readAndClearInterrupted } from '$lib/upload/interruption';

// WebKit can throw on the storage getter itself before any getItem call.
it('still initializes login preferences and upload recovery when storage is blocked', async () => {
	const original = Object.getOwnPropertyDescriptors(window);
	try {
		for (const key of ['localStorage', 'sessionStorage']) {
			Object.defineProperty(window, key, {
				configurable: true,
				get() {
					throw new DOMException('Storage unavailable', 'SecurityError');
				}
			});
		}
		vi.resetModules();
		const { theme } = await import('$lib/stores/theme.svelte');
		const { files } = await import('$lib/stores/files.svelte');
		expect(theme.current).toBe('auto');
		expect(files.viewMode).toBe('grid');
		expect(readPreference('oxi-theme')).toBeNull();
		writePreference('oxi-theme', 'dark');
		ensureActiveUser('visitor');
		expect(readAndClearInterrupted()).toEqual([]);
	} finally {
		for (const key of ['localStorage', 'sessionStorage'] as const) {
			Object.defineProperty(window, key, original[key]);
		}
	}
});

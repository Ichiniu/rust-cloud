/**
 * Theme store — light / dark / auto.
 *
 * Persists to the `oxi-theme` localStorage key (part of the normalised
 * `oxi-*` prefs namespace — see `$lib/utils/localStoragePrefs`) and
 * reflects the choice on `<html data-color-scheme>`. `auto` removes the
 * attribute so the OS `prefers-color-scheme` takes over. The anti-FOUC
 * inline script in app.html applies the stored value before first paint;
 * this store owns runtime changes from the UI.
 */
import { SvelteURL } from 'svelte/reactivity';
import { readPreference, writePreference } from '$lib/utils/localStoragePrefs';

export type Theme = 'light' | 'dark' | 'auto';

/**
 * localStorage key holding the active theme.
 *
 * Exported (not just module-private) because `src/app.html`'s anti-FOUC
 * inline script also reads it — that script runs before any JS bundle
 * loads, so it can't `import` here. The `app.html` copy is a hardcoded
 * string kept in sync by `theme.test.ts::app.html theme key matches
 * THEME_STORAGE_KEY`, which fails CI on any drift.
 */
export const THEME_STORAGE_KEY = 'oxi-theme';

function readInitial(): Theme {
	const v = readPreference(THEME_STORAGE_KEY);
	return v === 'light' || v === 'dark' ? v : 'auto';
}

const store = $state<{ theme: Theme }>({ theme: readInitial() });

function applyChrome(): void {
	if (typeof document === 'undefined') return;
	const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
	if (!meta) return;
	// A custom property's text may still contain light-dark(). Resolve it as
	// an actual color so browser chrome follows the active theme and mode.
	const probe = document.createElement('span');
	probe.style.color = 'var(--color-bg-page)';
	probe.hidden = true;
	document.documentElement.append(probe);
	const color = getComputedStyle(probe).color;
	probe.remove();
	if (color) meta.content = color;
}

/** Replace the global stylesheet in place without interrupting an upload.
 * Keep the old sheet applied until the new one loads at the same cascade position. */
export function reloadActiveTheme(): Promise<boolean> {
	const current = document.querySelector<HTMLLinkElement>('link#active-theme');
	if (!current) return Promise.resolve(false);
	const url = new SvelteURL(current.href);
	url.searchParams.set('v', String(Date.now()));
	const next = document.createElement('link');
	next.rel = 'stylesheet';
	next.href = url.href;
	return new Promise((resolve) => {
		const timeout = window.setTimeout(failed, 15000);
		function failed() {
			window.clearTimeout(timeout);
			next.onload = next.onerror = null;
			next.remove();
			resolve(false);
		}
		next.onload = () => {
			if (!current.isConnected) return failed();
			window.clearTimeout(timeout);
			next.onload = next.onerror = null;
			next.id = current.id;
			current.remove();
			applyChrome();
			resolve(true);
		};
		next.onerror = failed;
		current.after(next);
	});
}

function apply(theme: Theme): void {
	if (typeof document === 'undefined') return;
	const html = document.documentElement;
	if (theme === 'light' || theme === 'dark') html.setAttribute('data-color-scheme', theme);
	else html.removeAttribute('data-color-scheme');
	applyChrome();
}

if (typeof window !== 'undefined') {
	window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
		if (store.theme === 'auto') applyChrome();
	});
	document.getElementById('active-theme')?.addEventListener('load', applyChrome);
	applyChrome();
}

export function setTheme(theme: Theme): void {
	store.theme = theme;
	writePreference(THEME_STORAGE_KEY, theme === 'auto' ? null : theme);
	apply(theme);
}

export const theme = {
	get current() {
		return store.theme;
	},
	set: setTheme
};

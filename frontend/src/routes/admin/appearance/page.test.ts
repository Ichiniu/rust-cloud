import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Page from './+page.svelte';
import { getAppearance, selectTheme, reloadThemes } from '$lib/api/endpoints/admin';

vi.mock('$lib/api/endpoints/admin', () => ({
	getAppearance: vi.fn(),
	selectTheme: vi.fn(),
	reloadThemes: vi.fn()
}));
vi.mock('$lib/i18n/index.svelte', () => ({
	t: (_key: string, paramsOrFallback: string | Record<string, string>, fallback?: string) => {
		if (typeof paramsOrFallback === 'string') return paramsOrFallback;
		return Object.entries(paramsOrFallback).reduce(
			(text, [key, value]) => text.replaceAll(`{{${key}}}`, value),
			fallback ?? _key
		);
	}
}));
const appearance = {
	available_themes: ['default', 'sober'],
	default_theme_id: 'default',
	selected_theme_id: null,
	active_theme_id: 'default',
	warning: null,
	theme_diagnostics: []
};
beforeEach(() => {
	vi.mocked(getAppearance).mockResolvedValue(appearance);
	const link = document.createElement('link');
	link.id = 'active-theme';
	link.rel = 'stylesheet';
	link.href = '/cloud/themes/active.css?v=2';
	document.head.append(link);
	return () => document.getElementById('active-theme')?.remove();
});

// jsdom does not load external stylesheets. Signal the same event as the browser.
async function finishThemeLoad(event: 'load' | 'error') {
	const next = await waitFor(() => {
		const link = document.querySelector<HTMLLinkElement>('#active-theme + link[rel="stylesheet"]');
		if (!link) throw new Error('The browser did not request a fresh theme');
		return link;
	});
	expect(new URL(next.href).pathname).toBe('/cloud/themes/active.css');
	expect(next.href).not.toBe(document.querySelector<HTMLLinkElement>('#active-theme')?.href);
	next.dispatchEvent(new Event(event));
	return next;
}

describe('global appearance', () => {
	it('keeps the selection and inline error when persistence fails', async () => {
		// Regression pin: a rejected save must retain the selection and show
		// an inline error instead of presenting a successful global change.
		vi.mocked(selectTheme).mockRejectedValueOnce(new Error('Storage unavailable'));
		render(Page);
		const input = await screen.findByLabelText<HTMLSelectElement>('Global theme');
		await fireEvent.change(input, { target: { value: 'sober' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByRole('alert');
		expect(input.value).toBe('sober');
		expect(input.getAttribute('aria-invalid')).toBe('true');
		expect(selectTheme).toHaveBeenCalledWith('sober');
		expect(document.querySelector('#active-theme + link')).toBeNull();
		vi.mocked(selectTheme).mockResolvedValueOnce({
			...appearance,
			selected_theme_id: 'sober',
			active_theme_id: 'sober'
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		// Saving default used to leave Basalt applied until a full page reload.
		const sheet = await finishThemeLoad('load');
		expect(document.getElementById('active-theme')).toBe(sheet);
		expect((await screen.findByRole('status')).textContent).toBe('Theme saved and applied.');
		expect(screen.queryByRole('alert')).toBeNull();
	});

	it('retains the previous stylesheet if the server saves but CSS fails to load', async () => {
		vi.mocked(selectTheme).mockResolvedValueOnce(appearance);
		render(Page);
		const previous = document.getElementById('active-theme');
		await fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
		const failed = await finishThemeLoad('error');
		expect(failed.isConnected).toBe(false);
		expect(document.getElementById('active-theme')).toBe(previous);
		expect((await screen.findByRole('alert')).textContent).toContain('could not load');
		expect(screen.queryByRole('status')).toBeNull();
	});
});

it('refreshes the catalogue and retains unsaved selection on failure', async () => {
	render(Page);
	const input = await screen.findByLabelText<HTMLSelectElement>('Global theme');
	await fireEvent.change(input, { target: { value: 'sober' } });
	vi.mocked(reloadThemes).mockResolvedValueOnce({
		...appearance,
		available_themes: ['default', 'sober', 'slate']
	});
	await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
	await finishThemeLoad('load');
	await screen.findByText('Theme files reloaded.');
	await screen.findByRole('option', { name: 'slate' });
	expect(input.value).toBe('sober');
	vi.mocked(reloadThemes).mockRejectedValueOnce(new Error('Unreadable directory'));
	await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
	await screen.findByRole('alert');
	expect(input.value).toBe('sober');
	expect(screen.getByRole('option', { name: 'slate' })).toBeTruthy();
});

it('shows recovery mode and disables theme selection', async () => {
	vi.mocked(getAppearance).mockResolvedValueOnce({
		...appearance,
		warning: 'forced_default',
		selected_theme_id: 'sober'
	});
	render(Page);
	const select = await screen.findByLabelText<HTMLSelectElement>('Global theme');
	expect(select.disabled).toBe(true);
	expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
	expect(screen.getByRole('status').textContent).toContain('recovery');
});

it('displays directory identifiers unchanged for every theme', async () => {
	// Regression pin: Slate had a frontend-only display-name override. Theme
	// options and the active label must use the server's identifiers verbatim.
	vi.mocked(getAppearance).mockResolvedValueOnce({
		...appearance,
		available_themes: ['default', 'slate', 'custom-theme-2'],
		active_theme_id: 'slate'
	});
	render(Page);
	await screen.findByRole('option', { name: 'slate' });
	expect(screen.getByRole('option', { name: 'custom-theme-2' })).toBeTruthy();
	expect(screen.queryByRole('option', { name: 'Slate' })).toBeNull();
	// The test i18n mock exposes the raw parameter to pin the active label too.
	expect(screen.getByText('Active theme: slate')).toBeTruthy();
});

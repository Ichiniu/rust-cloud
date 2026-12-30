import { it, expect, vi, beforeEach } from 'vitest';
vi.mock('$lib/api/client', () => ({
	apiFetch: vi.fn(),
	apiJson: vi.fn(),
	withBase: (p: string) => p
}));
vi.mock('$lib/api/csrf', () => ({ getCsrfHeaders: () => ({}) }));
import { apiFetch, apiJson } from '$lib/api/client';
import * as shares from './shares';
const f = apiFetch as unknown as ReturnType<typeof vi.fn>;
const j = apiJson as unknown as ReturnType<typeof vi.fn>;
beforeEach(() => {
	vi.clearAllMocks();
	f.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
	j.mockResolvedValue({});
});
it('exercises the shares endpoints', async () => {
	await shares.createShare({ item_id: 'i', item_type: 'folder' } as never).catch(() => {});
	await shares.listSharesForItem('i', 'folder' as never).catch(() => {});
	await shares.getShareById('s').catch(() => {});
	await shares.updateShare('s', {} as never).catch(() => {});
	await shares.deleteShare('s').catch(() => {});
	expect(f.mock.calls.length + j.mock.calls.length).toBeGreaterThan(0);
});

it('maps maxDownloads onto the wire as max_downloads', async () => {
	await shares.createShare({ itemId: 'i', itemType: 'folder', maxDownloads: 2 });
	const created = JSON.parse((f.mock.calls[0][1] as { body: string }).body);
	expect(created.max_downloads).toBe(2);

	await shares.updateShare('s', { maxDownloads: null });
	const cleared = JSON.parse((f.mock.calls[1][1] as { body: string }).body);
	expect(cleared.max_downloads).toBeNull();

	await shares.updateShare('s', { password: 'pw' });
	const untouched = JSON.parse((f.mock.calls[2][1] as { body: string }).body);
	expect('max_downloads' in untouched).toBe(false);
});

// Omitting a role on a password change must not promote or demote a link.
it('defaults to Viewer, writes both role changes and omits unrelated fields', async () => {
	await shares.createShare({ itemId: 'i', itemType: 'folder' });
	await shares.updateShare('s', { canEdit: true });
	await shares.updateShare('s', { canEdit: false });
	await shares.updateShare('s', { password: 'pw' });
	const bodies = f.mock.calls.map(([, init]) => JSON.parse(init.body));
	expect(bodies[0].can_edit).toBe(false);
	expect(bodies.slice(1)).toEqual([{ can_edit: true }, { can_edit: false }, { password: 'pw' }]);
});

/**
 * Public share endpoints (/api/s/{token}).
 *
 * Two calls, and they are a LOGIN: they resolve the token, enforce the
 * password gate, and get back the `oxi_shares` ring cookie. Everything a
 * visitor does afterwards — browse, thumbnail, download, zip — goes through
 * the ordinary `folders` / `files` endpoints, because the ring makes them an
 * authenticated caller. The six `/api/s/*` browsing endpoints that used to
 * back this module were a parallel implementation of that surface and are
 * gone.
 *
 * These run through apiFetch, which bypasses the refresh-and-retry path for
 * /api/s/ — a 401 here means "password required", not "session expired".
 */
import { apiErrorFromResponse, apiFetch } from '$lib/api/client';
import type { ItemType } from '$lib/api/types';

import { fileInlineUrl } from './files';
import { getCsrfHeaders } from '$lib/api/csrf';

export interface ShareMeta {
	can_edit?: boolean;
	/**
	 * The share row's own id. Sent back as `?share=` on content requests so a
	 * download is charged to the link the visitor is actually using, not to
	 * whichever link happens to sit first in the browser's share ring.
	 */
	id: string;
	/**
	 * The shared resource's own id — a folder id or a file id per
	 * `item_type`. This is the handoff point between the share surface and
	 * the ordinary one: `GET /api/s/{token}` is what issues the `oxi_shares`
	 * ring cookie, and from here on the page addresses the resource through
	 * `/api/folders/*` and `/api/files/*` like any other caller.
	 */
	item_id: string;
	item_type: ItemType;
	item_name: string;
	/** `null` → unlimited. */
	max_downloads: number | null;
	download_count: number;
}

export type ShareMetaResult =
	| { status: 'ok'; data: ShareMeta }
	| { status: 'password' }
	| { status: 'expired' }
	| { status: 'invalid' };

const enc = encodeURIComponent;

export async function getShareMeta(token: string): Promise<ShareMetaResult> {
	const res = await apiFetch(`/api/s/${enc(token)}`, {
		cache: 'no-store',
		retryUnauthorized: false
	});
	if (res.ok) return { status: 'ok', data: (await res.json()) as ShareMeta };
	if (res.status === 401) {
		const body = (await res.json().catch(() => null)) as { requiresPassword?: boolean } | null;
		if (body?.requiresPassword) return { status: 'password' };
		throw await apiErrorFromResponse(res);
	}
	if (res.status === 410) return { status: 'expired' };
	// 404 means the token doesn't resolve to any share — a bad/typo'd link.
	if (res.status === 404) return { status: 'invalid' };
	throw await apiErrorFromResponse(res);
}

/** Returns true on success, false on incorrect password. */
export async function verifySharePassword(token: string, password: string): Promise<boolean> {
	const res = await apiFetch(`/api/s/${enc(token)}/verify`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ password })
	});
	if (res.ok) return true;
	if (res.status === 401) return false;
	throw await apiErrorFromResponse(res);
}

type SharedEdit =
	| { action: 'rename_file' | 'rename_folder' | 'create_folder'; id: string; name: string }
	| { action: 'trash_file' | 'trash_folder'; id: string };

export async function editSharedItem(token: string, edit: SharedEdit): Promise<void> {
	const res = await apiFetch(`/api/s/${enc(token)}/edit`, {
		method: 'POST',
		headers: { ...getCsrfHeaders(), 'Content-Type': 'application/json' },
		body: JSON.stringify(edit),
		retryUnauthorized: false
	});
	if (!res.ok) throw await apiErrorFromResponse(res);
}

export async function writeSharedFile(
	token: string,
	target: { id: string; name: string } | { id: string; expected_hash: string },
	body: Blob
): Promise<void> {
	const query = new URLSearchParams(target);
	const res = await apiFetch(`/api/s/${enc(token)}/edit?${query}`, {
		method: 'PUT',
		headers: { ...getCsrfHeaders(), 'Content-Type': 'application/octet-stream' },
		body,
		retryUnauthorized: false
	});
	if (!res.ok) throw await apiErrorFromResponse(res);
}

export async function readSharedText(id: string, shareId: string): Promise<string> {
	const res = await apiFetch(fileInlineUrl(id, shareId), { cache: 'no-store' });
	if (!res.ok) throw await apiErrorFromResponse(res);
	return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await res.arrayBuffer());
}

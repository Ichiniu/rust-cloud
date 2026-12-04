/**
 * Shared single-file download helper.
 *
 * Uses 3-lane 8 MiB resumable Range downloads (`tryChunkedDownload`) for large
 * files (>= 100 MiB) when File System Access API is available, surfacing live
 * progress + speed/ETA in the notification bell. Falls back seamlessly to a
 * native `<a download>` for small files or unsupported browsers.
 */
import { shouldUseChunkedDownload, tryChunkedDownload } from '$lib/api/endpoints/chunkedDownload';
import { fileDownloadUrl } from '$lib/api/endpoints/files';
import { t } from '$lib/i18n/index.svelte';
import { ui } from '$lib/stores/ui.svelte';
import { acquireUploadGuard, releaseUploadGuard } from '$lib/upload/interruption';
import { errorMessage } from '$lib/utils/errors';
import { UploadSpeedTracker } from '$lib/utils/uploadSpeed';

export function triggerNativeFileDownload(
	fileId: string,
	fileName: string,
	shareId?: string | null
): void {
	const a = document.createElement('a');
	a.href = fileDownloadUrl(fileId, shareId);
	a.download = fileName;
	document.body.appendChild(a);
	a.click();
	a.remove();
}

export async function downloadSingleFile(
	file: { id: string; name: string; size?: number | null },
	shareId?: string | null
): Promise<void> {
	const size = file.size ?? 0;
	if (!shouldUseChunkedDownload(size)) {
		triggerNativeFileDownload(file.id, file.name, shareId);
		return;
	}

	const ctl = new AbortController();
	const speed = new UploadSpeedTracker(size);
	const baseLabel = t('files.downloading_file', { name: file.name }, `Downloading ${file.name}…`);
	let nid: number | null = null;
	let guardAcquired = false;
	let waitingNetwork = false;
	let lastPct = 0;

	const refresh = (downloaded: number, total: number) => {
		if (nid === null) return;
		lastPct = total > 0 ? Math.min(99, Math.round((100 * downloaded) / total)) : 0;
		if (waitingNetwork) {
			ui.updateProgress(
				nid,
				lastPct,
				t(
					'files.download_waiting_network',
					{ progress: lastPct },
					`Waiting for connection (${lastPct}%)…`
				)
			);
			return;
		}
		const stats = speed.summary();
		ui.updateProgress(nid, lastPct, stats ? `${baseLabel} • ${stats}` : baseLabel);
	};

	try {
		const outcome = await tryChunkedDownload(file.id, file.name, size, shareId, {
			signal: ctl.signal,
			onStarted: () => {
				acquireUploadGuard();
				guardAcquired = true;
				nid = ui.startProgress(baseLabel, 'download', undefined, () => ctl.abort());
			},
			onProgress: (downloaded, total) => {
				speed.update(0, downloaded, downloaded);
				refresh(downloaded, total);
			},
			onStatus: (state) => {
				waitingNetwork = state === 'waiting_network';
				if (waitingNetwork) speed.pause();
				else speed.resume();
				if (nid !== null) {
					ui.updateProgress(
						nid,
						lastPct,
						waitingNetwork
							? t(
									'files.download_waiting_network',
									{ progress: lastPct },
									`Waiting for connection (${lastPct}%)…`
								)
							: baseLabel
					);
				}
			}
		});

		if (outcome === 'completed' && nid !== null) {
			ui.finishProgress(
				nid,
				t('files.download_complete', { name: file.name }, `Downloaded ${file.name}`),
				'success'
			);
		} else if (outcome === 'cancelled' && nid !== null) {
			ui.finishProgress(nid, t('files.download_cancelled', 'Download cancelled'), 'warning');
		} else if (outcome === 'fallback') {
			triggerNativeFileDownload(file.id, file.name, shareId);
		}
	} catch (err) {
		if (nid !== null) {
			ui.finishProgress(nid, errorMessage(err), 'error');
		}
	} finally {
		if (guardAcquired) releaseUploadGuard();
	}
}

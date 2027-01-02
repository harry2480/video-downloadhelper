import type { DownloaderPort, DownloadSnapshot } from '../shared/ports/download.port';
import { err, ok } from '../shared/utils';

/**
 * DownloaderPort の実装（要件定義 2.6）。
 *
 * **`chrome.downloads.download` を使わない。** ダウンロード名に介入する拡張機能が
 * 他に入っていると、そこへ渡した `filename` は捨てられ、オブジェクト URL の
 * UUID がそのままファイル名になる（TS では拡張子も付かない）。
 * 代わりに Offscreen Document で `<a download>` を押す。こちらの名前は残る。
 *
 * 保存先と、同名ファイルへの連番はブラウザの設定に従う。
 */

/** 保存が始まるのを待つ上限。ブラウザに止められると通知が来ない。 */
const START_TIMEOUT_MS = 10_000;

function toSnapshot(item: chrome.downloads.DownloadItem): DownloadSnapshot {
	// totalBytes は不明なとき 0 が入る。0 のまま進捗率を出すと常に 0% になるため、
	// 「分からない」として扱えるよう undefined へ倒す
	const totalBytes = item.totalBytes > 0 ? item.totalBytes : undefined;

	return {
		downloadId: item.id,
		state:
			item.state === 'complete'
				? 'complete'
				: item.state === 'interrupted'
					? 'interrupted'
					: 'in-progress',
		bytesReceived: item.bytesReceived,
		...(totalBytes !== undefined && { totalBytes }),
		...(item.error !== undefined && { interruptReason: item.error }),
	};
}

/** 指定した URL の保存が始まるのを待つ。始まらなければ undefined。 */
function waitForDownload(url: string): { id: Promise<number | undefined>; stop: () => void } {
	let stop = () => {};
	const id = new Promise<number | undefined>((resolve) => {
		const onCreated = (item: chrome.downloads.DownloadItem) => {
			if (item.url !== url) return;
			stop();
			resolve(item.id);
		};
		const timer = setTimeout(() => {
			stop();
			resolve(undefined);
		}, START_TIMEOUT_MS);
		stop = () => {
			clearTimeout(timer);
			chrome.downloads.onCreated.removeListener(onCreated);
		};
		chrome.downloads.onCreated.addListener(onCreated);
	});
	return { id, stop: () => stop() };
}

export function createDownloader(
	save: (objectUrl: string, filename: string) => Promise<void>,
): DownloaderPort {
	return {
		async start({ url, filename }) {
			// 依頼より先に待ち始める。後からでは開始の通知を取りこぼす
			const created = waitForDownload(url);
			try {
				await save(url, filename);
			} catch (error) {
				created.stop();
				return err({ reason: 'unknown', detail: String(error) });
			}

			const downloadId = await created.id;
			return downloadId === undefined ? err({ reason: 'denied' }) : ok(downloadId);
		},

		async cancel(downloadId) {
			try {
				await chrome.downloads.cancel(downloadId);
			} catch {
				// すでに完了・中断している場合に投げる。キャンセルの意図は満たされている
			}
		},

		async query(downloadIds) {
			const snapshots: DownloadSnapshot[] = [];

			for (const id of downloadIds) {
				try {
					const [item] = await chrome.downloads.search({ id });
					if (item !== undefined) snapshots.push(toSnapshot(item));
				} catch {
					// 履歴から消された ID。結果に含めない
				}
			}

			return snapshots;
		},

		subscribe(listener) {
			chrome.downloads.onChanged.addListener((delta) => {
				listener(delta.id);
			});
		},
	};
}

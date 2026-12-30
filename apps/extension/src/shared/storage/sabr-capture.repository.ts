import type { SabrCapture } from '../types';

/**
 * タブ単位の配信リクエスト雛形の永続化（UMP / SABR）。
 *
 * 雛形は署名付きの URL と本文を含むため、`chrome.storage.session` に置く。
 * `local` へ置くと視聴の痕跡がディスクへ残り、プライバシー方針に反する。
 * タブを閉じる・ページを移ると同時に捨てる。
 *
 * このファイルは `shared/` にありながら `chrome.*` を直接呼ぶ例外層
 * （docs/リポジトリ層設計規約.md 参照）。`media/` `processor/` からは参照しない。
 */

const KEY_PREFIX = 'sabr-capture:';

const tabKey = (tabId: number) => `${KEY_PREFIX}${tabId}`;

export type SabrCaptureRepository = {
	findByTab: (tabId: number) => Promise<SabrCapture | undefined>;
	saveForTab: (tabId: number, capture: SabrCapture) => Promise<void>;
	clearTab: (tabId: number) => Promise<void>;
};

export function createSabrCaptureRepository(): SabrCaptureRepository {
	return {
		async findByTab(tabId) {
			const key = tabKey(tabId);
			try {
				const stored = await chrome.storage.session.get(key);
				return stored[key] as SabrCapture | undefined;
			} catch (error) {
				throw new Error(`配信リクエストの取得に失敗しました: ${String(error)}`);
			}
		},

		async saveForTab(tabId, capture) {
			try {
				await chrome.storage.session.set({ [tabKey(tabId)]: { ...capture } });
			} catch (error) {
				throw new Error(`配信リクエストの保存に失敗しました: ${String(error)}`);
			}
		},

		async clearTab(tabId) {
			try {
				await chrome.storage.session.remove(tabKey(tabId));
			} catch (error) {
				throw new Error(`配信リクエストの破棄に失敗しました: ${String(error)}`);
			}
		},
	};
}

/**
 * ページ内フック（MAIN world）の登録。
 *
 * UMP / SABR の配信は POST の本文がないと続きを取得できず、その本文は
 * `chrome.webRequest` からは読めない。ページと同じ世界で動くスクリプトで
 * 写し取る必要がある（`content/sabr-hook.ts`、要件定義 8 章）。
 *
 * **manifest の `content_scripts` へは書けない。** ビルド時に本体が
 * 動的 import のローダーへ差し替わり、MAIN world ではページの CSP に
 * 縛られて読み込めない。ここでブラウザ自身に注入させる（CSP を受けない）。
 * 実体は `public/sabr-hook.js`（`scripts/build-sabr-hook.mjs` が組み立てる）。
 */

const SCRIPT_ID = 'sabr-hook';
const SCRIPT_FILE = 'sabr-hook.js';

/** 対象は YouTube のみ。他のサイトのページ内へは入れない。 */
const MATCHES = ['*://*.youtube.com/*', '*://*.youtube-nocookie.com/*'];

/**
 * 登録する。すでに登録済みなら内容を更新する。
 *
 * 登録はブラウザ側に残るため、Service Worker の再起動ごとに増えない。
 * 更新で対象や実体の位置が変わった場合に合わせ直す必要があるので、
 * 起動のたびに宣言し直す形にする。
 */
export async function registerMainWorldHook(): Promise<void> {
	const script: chrome.scripting.RegisteredContentScript = {
		id: SCRIPT_ID,
		js: [SCRIPT_FILE],
		matches: MATCHES,
		runAt: 'document_start',
		// ページの fetch / XHR を観測するため、ページと同じ世界へ入れる
		world: 'MAIN',
		allFrames: true,
		persistAcrossSessions: true,
	};

	try {
		const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });

		if (registered.length > 0) {
			await chrome.scripting.updateContentScripts([script]);
			return;
		}

		await chrome.scripting.registerContentScripts([script]);
	} catch {
		// 登録できない環境でも他の検出は動く。UMP は「未対応」の表示のままになる
	}
}

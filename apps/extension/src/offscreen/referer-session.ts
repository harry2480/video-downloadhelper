import { type ObservedReferrer, tagUrl } from '../processor/referer';
import type { RefererMessage } from '../shared/messages';

/**
 * 1 回の組み立ての間だけ Referer を付ける。
 *
 * ヘッダーの書き換えは Service Worker にしかできないため、取得の前に依頼して
 * 反映を待つ。付けられなくても取得は続ける（付けなくても通るサイトが多い）。
 */
export type RefererSession = {
	/** Referer の付く形にした URL を返す。取得にはこちらを使う */
	prepare: (url: string) => Promise<string>;
	/** 置いたルールを外す */
	close: () => Promise<void>;
};

async function send(message: RefererMessage): Promise<boolean> {
	try {
		return (await chrome.runtime.sendMessage(message)) === true;
	} catch {
		return false;
	}
}

let nextTag = 1;

export function createRefererSession(observed: ObservedReferrer | undefined): RefererSession {
	if (observed === undefined) return { prepare: async (url) => url, close: async () => {} };

	const tag = nextTag++;
	const ready = send({ kind: 'set-referer', tag, observedReferrer: observed });

	return {
		prepare: async (url) => ((await ready) ? tagUrl(url, tag) : url),

		async close() {
			await ready;
			await send({ kind: 'clear-referer', tag });
		},
	};
}

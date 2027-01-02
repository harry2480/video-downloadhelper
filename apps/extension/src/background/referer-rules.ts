import {
	MAX_RULES_PER_TAG,
	type ObservedReferrer,
	refererRules,
	tagUrl,
} from '../processor/referer';
import type { RefererMessage } from '../shared/messages';

/**
 * 拡張機能自身の取得に Referer を付ける。
 *
 * `fetch` では別サイトの Referer を指定できないため、送信時のヘッダーを
 * 書き換えるルールを置く。**対象は、この拡張機能が出す目印付きの取得だけ。**
 * ページの通信には触れない。
 *
 * ルールは取得が終わるたびに外す。途中で止まって残っても、同じ目印の取得が
 * 無い限り効かず、番号が再び使われるときに置き換わる。
 */

/** Service Worker 自身の取得に使う目印の始まり。Offscreen Document は 1 から振る。 */
let nextOwnTag = 1_000_000;

const ruleIdsOf = (tag: number) =>
	Array.from({ length: MAX_RULES_PER_TAG }, (_, index) => tag * MAX_RULES_PER_TAG + index);

async function removeRules(tag: number): Promise<void> {
	await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIdsOf(tag) });
}

async function setRules(tag: number, observed: ObservedReferrer): Promise<void> {
	await chrome.declarativeNetRequest.updateSessionRules({
		removeRuleIds: ruleIdsOf(tag),
		addRules: refererRules(observed, tag).map(({ urlFilter, referer, priority }, index) => ({
			id: tag * MAX_RULES_PER_TAG + index,
			priority,
			condition: {
				urlFilter,
				initiatorDomains: [chrome.runtime.id],
				resourceTypes: ['xmlhttprequest'],
			},
			action: {
				type: 'modifyHeaders',
				requestHeaders: [{ header: 'referer', operation: 'set', value: referer }],
			},
		})),
	});
}

/** Offscreen Document からの依頼を反映する。 */
export async function applyRefererMessage(message: RefererMessage): Promise<void> {
	if (message.kind === 'set-referer') await setRules(message.tag, message.observedReferrer);
	else await removeRules(message.tag);
}

/**
 * Service Worker 自身の取得の間だけ、Referer を付ける。
 *
 * 付けられなくても取得は行う。付けなくても通るサイトが多い。
 */
export async function withReferer(
	url: string,
	observed: ObservedReferrer | undefined,
	send: (url: string) => Promise<Response>,
): Promise<Response> {
	if (observed === undefined) return send(url);

	const tag = nextOwnTag++;
	try {
		await setRules(tag, observed);
	} catch {
		return send(url);
	}

	try {
		return await send(tagUrl(url, tag));
	} finally {
		await removeRules(tag).catch(() => undefined);
	}
}

/**
 * ページ内のフックと Content Script の間の取り決め。
 *
 * 両者は別バンドル（MAIN world / ISOLATED world）だが同じ `content/` に属し、
 * `window.postMessage` でしか会話できない。**ページ上の他のスクリプトも
 * 同じ経路を使える**ため、印を付けて区別する。印はなりすませるので、
 * これは選別のためのものであって信用の根拠ではない。中身の検証は
 * Background 側で行う（`shared/messages.ts`）。
 */

export const SABR_BRIDGE_SOURCE = 'video-download-helper/sabr-request';

export type SabrBridgeMessage = {
	source: typeof SABR_BRIDGE_SOURCE;
	url: string;
	/** リクエスト本文（base64） */
	body: string;
};

export function parseSabrBridgeMessage(value: unknown): SabrBridgeMessage | undefined {
	if (typeof value !== 'object' || value === null) return undefined;

	const message = value as Partial<SabrBridgeMessage>;
	if (message.source !== SABR_BRIDGE_SOURCE) return undefined;
	if (typeof message.url !== 'string' || typeof message.body !== 'string') return undefined;

	return { source: SABR_BRIDGE_SOURCE, url: message.url, body: message.body };
}

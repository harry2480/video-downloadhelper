import { isHttpUrl } from '../shared/utils';

/** ページが動画を読み込んだときの参照元。 */
export type ObservedReferrer = {
	/** ページが実際に送っていた Referer */
	referrer: string;
	/** そのときの宛先 */
	sourceUrl: string;
};

/** ある範囲の宛先へ付ける Referer。 */
type RefererRule = {
	/** 宛先の範囲（declarativeNetRequest の urlFilter） */
	urlFilter: string;
	referer: string;
	/** 大きいほど優先する */
	priority: number;
};

/** 1 回の取得で使うルール数の上限。 */
export const MAX_RULES_PER_TAG = 3;

const fragmentOf = (tag: number) => `#vdh-${tag}`;

/**
 * 取得する URL に目印を付ける。
 *
 * ルールは URL でしか宛先を区別できない。同じ配信元から別ページの動画を
 * 同時に保存しても Referer が混ざらないよう、取得ごとの目印を付ける。
 * **フラグメントはサーバーへ送られず、リダイレクト先へは引き継がれる。**
 */
export function tagUrl(url: string, tag: number): string {
	return url.replace(/#.*$/s, '') + fragmentOf(tag);
}

/**
 * 目印の付いた取得に使うルールを決める。付けるものがなければ空。
 *
 * ページが送っていた値をそのまま使うのは、同じ配信元と、参照元自身に限る。
 * それ以外（セグメントだけ別ホストなど）にはオリジンだけを送る。
 * ブラウザの既定と同じで、ページの URL を余計な相手へ知らせない。
 */
export function refererRules(observed: ObservedReferrer, tag: number): RefererRule[] {
	if (!isHttpUrl(observed.referrer) || !isHttpUrl(observed.sourceUrl)) return [];

	const referrer = new URL(observed.referrer);
	// 暗号化されたページの URL を、平文の通信へ載せない
	const isSecure = referrer.protocol === 'https:';
	const origins = new Set([new URL(observed.sourceUrl).origin, referrer.origin]);
	const end = `*${fragmentOf(tag)}|`;

	return [
		...[...origins]
			.filter((origin) => !isSecure || origin.startsWith('https:'))
			.map((origin) => ({
				urlFilter: `|${origin}/${end}`,
				referer: observed.referrer,
				priority: 2,
			})),
		{
			urlFilter: `|${isSecure ? 'https://' : 'http'}${end}`,
			referer: `${referrer.origin}/`,
			priority: 1,
		},
	];
}

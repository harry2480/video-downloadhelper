/**
 * マニフェストの再フェッチ。
 *
 * Chrome 拡張はネットワークレスポンスのボディを読めない
 * （`webRequest.filterResponseData` は Firefox 専用）ため、検出した URL を
 * 拡張機能側で取得し直して解析する（要件定義 2.2）。
 *
 * コアロジック層はこの interface だけを知る。実装は実行コンテキスト層が注入する。
 */

/** 取得できなかった理由。FetchTextResult からのみ参照する。 */
type FetchTextFailure =
	/** 通信に失敗した。オフライン、DNS、CORS 等 */
	| { reason: 'network' }
	/** 2xx 以外が返った。認証・有効期限切れの URL で起きる */
	| { reason: 'http-error'; status: number }
	/** マニフェストとしては大きすぎる。取り違えの可能性が高い */
	| { reason: 'too-large' };

export type FetchTextResult = { ok: true; text: string } | ({ ok: false } & FetchTextFailure);

/** ページが送っていた Referer と、そのときの宛先。同じものを付けて取得する */
type ObservedReferrer = { referrer: string; sourceUrl: string };

type FetchRangeOptions = {
	observedReferrer?: ObservedReferrer;
	/** 読み始める位置（バイト） */
	offset: number;
	/** 読む長さの上限（バイト） */
	length: number;
	/** プライベートネットワーク宛を許すか。検出元自体がプライベートな場合のみ真にする */
	allowPrivateHosts: boolean;
};

export type FetchRangeResult = { ok: true; bytes: Uint8Array } | { ok: false };

export type MediaFetcherPort = {
	/** テキストとして取得する。マニフェストの取得にのみ使う */
	fetchText: (url: string, observedReferrer?: ObservedReferrer) => Promise<FetchTextResult>;
	/** 一部分だけをバイト列で取得する。中身の種類を調べるために使う */
	fetchRange: (url: string, options: FetchRangeOptions) => Promise<FetchRangeResult>;
};

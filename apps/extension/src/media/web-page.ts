/**
 * 動画の代わりに Web ページ（エラーやログインの画面）が返っていないかの判定。
 *
 * 参照元の確認や有効期限切れで、200 のまま HTML を返すサイトがある。
 * 気づかずに保存すると、再生できないファイルを「完了」と伝えてしまう。
 */

/** 判定に使う先頭の長さ（バイト）。 */
export const WEB_PAGE_HEAD_BYTES = 512;

const LEADING_TAGS = /^(<!doctype html|<html|<head|<body|<title|<script|<meta|<!--)/i;

/**
 * 先頭のバイト列が Web ページか。
 *
 * **Content-Type だけでは決めない。** 動画のセグメントに text/html を付けて
 * 配るサイトがあり、正しい動画まで弾いてしまう。
 */
export function looksLikeWebPage(head: Uint8Array): boolean {
	// BOM は TextDecoder が落とす
	const text = new TextDecoder().decode(head.subarray(0, WEB_PAGE_HEAD_BYTES));
	return LEADING_TAGS.test(text.trimStart());
}

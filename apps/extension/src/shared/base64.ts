/**
 * バイト列と base64 文字列の相互変換。
 *
 * **バイト列のまま運ばない場所があるため必要になる。** ページ内のフックから
 * Background へは `window.postMessage` を経由し、`chrome.storage.session` にも
 * 置く。どちらも構造化クローンでバイト列を運べる保証がないため、
 * 境界をまたぐ間だけ文字列にする。
 */

/** base64 として妥当な文字だけで構成されているか。 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** 一度に変換する長さ。引数を積みすぎると `String.fromCharCode` が落ちる。 */
const CHUNK = 0x8000;

export function encodeBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let offset = 0; offset < bytes.length; offset += CHUNK) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
	}
	return btoa(binary);
}

/**
 * base64 を読み戻す。読めない文字列は `undefined`。
 *
 * **信頼できない入力を渡される前提**（ページ内のフック由来）。例外を投げず、
 * 呼び出し側が「受け取らない」判断を取れる形で返す。
 */
export function decodeBase64(text: string): Uint8Array<ArrayBuffer> | undefined {
	if (text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) return undefined;

	try {
		const binary = atob(text);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index += 1) {
			bytes[index] = binary.charCodeAt(index);
		}
		return bytes;
	} catch {
		return undefined;
	}
}

import { encodeBase64 } from '../shared/base64';
import { SABR_BRIDGE_SOURCE, type SabrBridgeMessage } from './sabr-bridge';

/**
 * ページと同じ世界（MAIN world）で動く、配信リクエストの観測。
 *
 * YouTube の UMP / SABR 配信は、URL だけでは続きを取得できない。
 * どの品質を・どこから欲しいかは POST の本文で伝える形になっており、
 * その本文には配信側が発行した設定が入っていて拡張機能側では再現できない。
 * `chrome.webRequest` は本文を読めないため、**ページのプレイヤーが実際に
 * 送った 1 回ぶんをここで写し取る**（要件定義 8 章）。
 *
 * 守っていること:
 * - **通信を書き換えない。** 元の関数へそのまま渡し、戻り値も触らない
 * - 配信元（`*.googlevideo.com/videoplayback`）宛の POST だけを見る
 * - 応答は読まない。写すのは要求の宛先と本文だけ
 * - 例外を外へ出さない。フックの失敗でページの再生を壊さない
 *
 * このスクリプトは `chrome.*` へ触れない（MAIN world には存在しない）。
 * 受け渡しは `window.postMessage` で Content Script（ISOLATED world）へ行う。
 */

const HOST_SUFFIX = '.googlevideo.com';
const MEDIA_PATH = '/videoplayback';

/** 雛形として送る本文の上限。実測は数 KB で、桁を弾くための値。 */
const MAX_BODY_BYTES = 128 * 1024;

/** 直前に送った本文。再生中は同じ形の要求が何度も飛ぶため、同じものは送らない。 */
let lastSent = '';

function isSabrRequest(url: string): boolean {
	try {
		const parsed = new URL(url, location.href);
		if (parsed.protocol !== 'https:') return false;
		if (!parsed.hostname.toLowerCase().endsWith(HOST_SUFFIX)) return false;
		return parsed.pathname === MEDIA_PATH;
	} catch {
		return false;
	}
}

function send(url: string, body: Uint8Array): void {
	if (body.length === 0 || body.length > MAX_BODY_BYTES) return;

	const encoded = encodeBase64(body);
	if (encoded === lastSent) return;
	lastSent = encoded;

	const message: SabrBridgeMessage = { source: SABR_BRIDGE_SOURCE, url, body: encoded };
	// 宛先を自分自身のオリジンに限る（`/` は「この文書と同じオリジン」の意）。
	// `location.origin` は about:blank 等で "null" になり、指定として使えない
	window.postMessage(message, '/');
}

/** 同期的にバイト列を取り出せる本文だけを扱う。取れないものは見送る。 */
function toBytes(body: unknown): Uint8Array | undefined {
	if (typeof body === 'string') return new TextEncoder().encode(body);
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (ArrayBuffer.isView(body)) {
		return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	}
	return undefined;
}

function observeFetch(input: RequestInfo | URL, init?: RequestInit): void {
	const request = input instanceof Request ? input : undefined;
	const url = request?.url ?? String(input);
	if (!isSabrRequest(url)) return;

	const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
	if (method !== 'POST') return;

	const bytes = toBytes(init?.body);
	if (bytes !== undefined) {
		send(url, bytes);
		return;
	}

	// Request オブジェクトに本文が載っている形。複製してから読む
	// （元の本文は一度しか読めない。触ると再生が止まる）
	if (request === undefined) return;
	void request
		.clone()
		.arrayBuffer()
		.then((buffer) => send(url, new Uint8Array(buffer)))
		.catch(() => undefined);
}

function hookFetch(): void {
	const original = window.fetch;

	window.fetch = function patchedFetch(input: RequestInfo | URL, init?: RequestInit) {
		try {
			observeFetch(input, init);
		} catch {
			// 観測の失敗で通信を止めない
		}
		return original.call(this, input, init);
	};
}

function hookXhr(): void {
	const { open, send: originalSend } = XMLHttpRequest.prototype;
	/** open で分かる情報を send まで持ち越す。インスタンスへ生やさない */
	const pending = new WeakMap<XMLHttpRequest, { method: string; url: string }>();

	XMLHttpRequest.prototype.open = function patchedOpen(
		this: XMLHttpRequest,
		method: string,
		url: string | URL,
		...rest: unknown[]
	) {
		try {
			pending.set(this, { method: String(method).toUpperCase(), url: String(url) });
		} catch {
			// 観測の失敗で通信を止めない
		}
		// biome-ignore lint/suspicious/noExplicitAny: 元の実装へそのまま委譲するため
		return (open as any).call(this, method, url, ...rest);
	} as typeof XMLHttpRequest.prototype.open;

	XMLHttpRequest.prototype.send = function patchedSend(this: XMLHttpRequest, body?: unknown) {
		try {
			const context = pending.get(this);
			const bytes = toBytes(body);
			if (context?.method === 'POST' && bytes !== undefined && isSabrRequest(context.url)) {
				send(new URL(context.url, location.href).toString(), bytes);
			}
		} catch {
			// 観測の失敗で通信を止めない
		}
		// biome-ignore lint/suspicious/noExplicitAny: 元の実装へそのまま委譲するため
		return (originalSend as any).call(this, body);
	} as typeof XMLHttpRequest.prototype.send;
}

try {
	hookFetch();
	hookXhr();
} catch {
	// 差し替えられない環境ではページの動作をそのままにする
}

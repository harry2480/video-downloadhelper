import type {
	FetchByteRange,
	SegmentFetcherPort,
	SegmentFetchFailure,
} from '../shared/ports/segment-fetcher.port';
import { discardBody, readBytesWithinLimit, readTextWithinLimit } from '../shared/stream';
import { err, isHttpUrl, isPrivateHostUrl, ok, type Result } from '../shared/utils';

/**
 * セグメント取得の実装。
 *
 * `credentials: 'include'` を指定する。マニフェスト再フェッチと同じ理由で、
 * Cookie 付きで配信されるセグメントは付けないと 403 になる
 * （`background/media-fetcher.adapter.ts` を参照）。
 *
 * 取得した内容は保存にのみ使い、外部へ送信しない（要件定義 12 章）。
 *
 * **リダイレクトの着地点も確かめる。** 計画の時点で宛先を絞っても、
 * `redirect: 'follow'` のままではリダイレクトでループバックや LAN へ
 * 連れて行かれる。最終 URL が方針から外れていれば結果を捨てる。
 */

/**
 * 1 セグメントの上限。
 *
 * **1 本ぶんはメモリに載る。** 逐次書き込みにしても、復号と検証のために
 * セグメント単位では一度メモリへ置く必要があるため、ここは残る。
 * TS セグメントは通常 10 秒で数 MB。1GB あれば取りこぼさない。
 * 1 本で全体を成す DASH の SegmentBase は `PlannedSegment.maxBytes` で
 * 個別に緩める（`processor/download-plan.ts`）。
 */
const MAX_SEGMENT_BYTES = 1024 * 1024 * 1024;

/** マニフェストとして妥当な上限。Background 側の再フェッチと揃える。 */
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

/**
 * UMP の 1 応答の上限。
 *
 * 1 回で返るのは数秒〜数十秒ぶんのメディアで、実測では数 MB。
 * **1 応答はメモリに載る**ため、桁違いの応答を読み込まないための歯止め。
 */
const MAX_UMP_RESPONSE_BYTES = 128 * 1024 * 1024;

/**
 * 応答が返らないまま待ち続けないための上限。
 *
 * **本文を読み終えるまでが対象。** 1 本で数 GB になる SegmentBase を
 * 細い回線で取ると分単位で掛かる。短く切ると、動く構成を失敗にしてしまう。
 */
const TIMEOUT_MS = 30 * 60_000;

export type OffscreenFetcher = SegmentFetcherPort & {
	/** マニフェストの取得。Media Playlist を読むために使う */
	fetchText: (url: string) => Promise<{ ok: true; text: string } | { ok: false }>;
	/**
	 * UMP（SABR）の取得。
	 *
	 * 続きを求めるための申告を本文に載せるため、GET ではなく POST になる
	 * （`processor/ump-download.ts`）。応答は 1 回ぶんのメディアデータ。
	 */
	postBytes: (
		url: string,
		body: Uint8Array<ArrayBuffer>,
	) => Promise<Result<Uint8Array<ArrayBuffer>, SegmentFetchFailure>>;
};

type FetcherOptions = {
	/** プライベートネットワーク宛を許すか。組み立ての依頼ごとに決まる */
	allowPrivateHosts?: boolean;
	/** テストでは fetch を差し替える */
	fetchImpl?: typeof fetch;
};

/**
 * 応答が要求どおりの範囲かを `Content-Range` で確かめる。
 *
 * ヘッダーを返さないサーバーもあるため、**無い場合は判定しない**
 * （206 と実長の検証は別に効いている）。返してきた場合に食い違いを見逃さない。
 */
function matchesRequestedRange(response: Response, range: FetchByteRange): boolean {
	const header = response.headers.get('content-range');
	if (header === null) return true;

	const matched = /^bytes\s+(\d+)-(\d+)\//.exec(header.trim());
	// 解析できない形。範囲を確かめられない以上、そのまま連結しない
	if (matched === null) return false;

	return (
		Number(matched[1]) === range.offset && Number(matched[2]) === range.offset + range.length - 1
	);
}

export function createSegmentFetcher(options: FetcherOptions = {}): OffscreenFetcher {
	const fetchImpl = options.fetchImpl ?? fetch;

	/** 取得してよい宛先か。リダイレクトの着地点にも同じ物差しを当てる。 */
	function isAllowed(url: string): boolean {
		if (!isHttpUrl(url)) return false;
		return options.allowPrivateHosts === true || !isPrivateHostUrl(url);
	}

	async function request(url: string, range?: FetchByteRange): Promise<Response | undefined> {
		const response = await fetchImpl(url, {
			credentials: 'include',
			redirect: 'follow',
			signal: AbortSignal.timeout(TIMEOUT_MS),
			// Range は両端を含む。length が 0 の範囲は要求しない（下で弾く）
			...(range !== undefined && {
				headers: { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` },
			}),
		});

		// リダイレクトで方針の外へ出ていたら、本文を読まずに捨てる
		if (response.url !== '' && !isAllowed(response.url)) {
			await discardBody(response.body);
			return undefined;
		}

		return response;
	}

	return {
		async fetchBytes(url, fetchOptions) {
			if (!isAllowed(url)) return err({ reason: 'network' });

			const range = fetchOptions?.range;
			// 長さ 0 の範囲は Range ヘッダーとして表現できない
			if (range !== undefined && (range.length <= 0 || range.offset < 0)) {
				return err({ reason: 'range-not-satisfied' });
			}

			try {
				const response = await request(url, range);
				if (response === undefined) return err({ reason: 'network' });

				if (!response.ok) {
					// ボディを捨てて接続を解放する。読まないまま放置しない
					await discardBody(response.body);
					return err({ reason: 'http-error', status: response.status });
				}

				// **Range を無視するサーバーがある。** 206 で返らないなら
				// 全体が返っている可能性が高い。気づかずに連結すると、
				// 同じ内容を繰り返した壊れたファイルになる
				if (range !== undefined && response.status !== 206) {
					await discardBody(response.body);
					return err({ reason: 'range-not-satisfied' });
				}

				// **206 は「要求した範囲」を保証しない。** 同じ長さの別範囲を
				// 返すサーバーでは長さの検証も通り、中身がずれたまま連結される
				if (range !== undefined && !matchesRequestedRange(response, range)) {
					await discardBody(response.body);
					return err({ reason: 'range-not-satisfied' });
				}

				// 呼び出し側の上限・範囲の長さ・既定の上限のうち最も小さいものを使う
				const limit = Math.min(
					fetchOptions?.maxBytes ?? Number.POSITIVE_INFINITY,
					range?.length ?? Number.POSITIVE_INFINITY,
					MAX_SEGMENT_BYTES,
				);

				const declared = Number(response.headers.get('content-length'));
				if (Number.isFinite(declared) && declared > limit) {
					await discardBody(response.body);
					return err({ reason: 'too-large' });
				}

				// 読みながら測る。Content-Length を返さない応答では
				// 確保してから測っても手遅れになる
				const read = await readBytesWithinLimit(response.body, limit);
				if (!read.ok) return err({ reason: 'too-large' });

				// 206 でも短い応答が返ることがある。足りないまま連結しない
				if (range !== undefined && read.bytes.byteLength !== range.length) {
					return err({ reason: 'range-not-satisfied' });
				}

				return ok(read.bytes);
			} catch {
				// タイムアウト・DNS・CORS 等
				return err({ reason: 'network' });
			}
		},

		async postBytes(url, body) {
			if (!isAllowed(url)) return err({ reason: 'network' });

			try {
				const response = await fetchImpl(url, {
					method: 'POST',
					body,
					credentials: 'include',
					redirect: 'follow',
					signal: AbortSignal.timeout(TIMEOUT_MS),
				});

				// リダイレクトで方針の外へ出ていたら、本文を読まずに捨てる
				if (response.url !== '' && !isAllowed(response.url)) {
					await discardBody(response.body);
					return err({ reason: 'network' });
				}

				if (!response.ok) {
					await discardBody(response.body);
					return err({ reason: 'http-error', status: response.status });
				}

				const declared = Number(response.headers.get('content-length'));
				if (Number.isFinite(declared) && declared > MAX_UMP_RESPONSE_BYTES) {
					await discardBody(response.body);
					return err({ reason: 'too-large' });
				}

				const read = await readBytesWithinLimit(response.body, MAX_UMP_RESPONSE_BYTES);
				if (!read.ok) return err({ reason: 'too-large' });

				return ok(read.bytes);
			} catch {
				return err({ reason: 'network' });
			}
		},

		async fetchText(url) {
			if (!isAllowed(url)) return { ok: false };

			try {
				const response = await request(url);
				if (response === undefined) return { ok: false };

				if (!response.ok) {
					await discardBody(response.body);
					return { ok: false };
				}

				const declared = Number(response.headers.get('content-length'));
				if (Number.isFinite(declared) && declared > MAX_MANIFEST_BYTES) {
					await discardBody(response.body);
					return { ok: false };
				}

				// 上限を超えた時点で打ち切る。読み切ってから測っても手遅れになる
				return await readTextWithinLimit(response.body, MAX_MANIFEST_BYTES);
			} catch {
				return { ok: false };
			}
		},
	};
}

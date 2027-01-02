import type {
	FetchRangeResult,
	FetchTextResult,
	MediaFetcherPort,
} from '../shared/ports/media-fetcher.port';
import { discardBody, readHead, readTextWithinLimit } from '../shared/stream';
import { isHttpUrl, isPrivateHostUrl } from '../shared/utils';
import { withReferer } from './referer-rules';

/**
 * マニフェスト再フェッチの実装。
 *
 * `credentials: 'include'` を指定する。ページが取得できたマニフェストは
 * Cookie 付きで配信されていることがあり、付けないと 403 になる。
 * ホスト権限があるため送信でき、これはページが行ったのと同じリクエスト。
 *
 * 取得した内容は解析にのみ使い、外部へ送信しない（要件定義 12 章）。
 */

/**
 * マニフェストとして妥当な上限。超える場合は取り違えの可能性が高い。
 *
 * 数万本のセグメントを列挙する長尺 VOD の Media Playlist は数十 MB になる。
 * offscreen 側（`offscreen/segment-fetcher.ts`）と揃えること。
 */
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

/** 応答が返らないまま待ち続けないための上限。 */
const TIMEOUT_MS = 60_000;

/** 中身を調べるだけの取得は短く切る。遅くても保存には影響しない。 */
const RANGE_TIMEOUT_MS = 15_000;

/** テストでは fetch を差し替える。 */
export function createMediaFetcher(fetchImpl: typeof fetch = fetch): MediaFetcherPort {
	return {
		async fetchText(url, observedReferrer): Promise<FetchTextResult> {
			try {
				const response = await withReferer(url, observedReferrer, (target) =>
					fetchImpl(target, {
						credentials: 'include',
						redirect: 'follow',
						signal: AbortSignal.timeout(TIMEOUT_MS),
					}),
				);

				if (!response.ok) {
					await discardBody(response.body);
					return { ok: false, reason: 'http-error', status: response.status };
				}

				// 明らかに大きいものは読む前に弾く。ただしこれだけに頼らない
				const declaredLength = Number(response.headers.get('content-length'));
				if (Number.isFinite(declaredLength) && declaredLength > MAX_MANIFEST_BYTES) {
					await discardBody(response.body);
					return { ok: false, reason: 'too-large' };
				}

				const read = await readTextWithinLimit(response.body, MAX_MANIFEST_BYTES);
				if (!read.ok) return { ok: false, reason: 'too-large' };

				return { ok: true, text: read.text };
			} catch {
				// タイムアウト・DNS・CORS 等。理由の細分化はユーザーへの表示に寄与しない
				return { ok: false, reason: 'network' };
			}
		},

		async fetchRange(
			url,
			{ offset, length, allowPrivateHosts, observedReferrer },
		): Promise<FetchRangeResult> {
			// 宛先はマニフェスト由来のことがある。公開ページから LAN を叩かせない
			const isAllowed = (target: string) =>
				isHttpUrl(target) && (allowPrivateHosts || !isPrivateHostUrl(target));
			if (!isAllowed(url)) return { ok: false };

			try {
				const response = await withReferer(url, observedReferrer, (target) =>
					fetchImpl(target, {
						credentials: 'include',
						redirect: 'follow',
						headers: { Range: `bytes=${offset}-${offset + length - 1}` },
						signal: AbortSignal.timeout(RANGE_TIMEOUT_MS),
					}),
				);

				const redirectedOutside = response.url !== '' && !isAllowed(response.url);
				// 範囲指定を無視された場合、先頭から読むなら使えるが途中からは使えない
				const isUsable = response.status === 206 || (response.status === 200 && offset === 0);
				if (redirectedOutside || !isUsable) {
					await discardBody(response.body);
					return { ok: false };
				}

				return { ok: true, bytes: await readHead(response.body, length) };
			} catch {
				return { ok: false };
			}
		},
	};
}

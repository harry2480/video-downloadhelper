/**
 * SABR の取得先の判定と組み立て。
 *
 * ページから受け取った URL をそのまま送り先にしない（要件定義 12 章）。
 * ページ内で動くフックが送ってくる値は、**ページが差し替えられる**前提で
 * 扱う必要がある。宛先をここで絞り、配信元以外へは投げない。
 */

/** 動画データの配信元。 */
const MEDIA_HOST_SUFFIX = '.googlevideo.com';

/** 配信の入口。パスはこれだけを許す */
const MEDIA_PATH = '/videoplayback';

/** リクエスト連番のパラメータ名。同じ値で送り続けると重複要求として扱われる */
const REQUEST_NUMBER_PARAM = 'rn';

/**
 * 取得してよい SABR の URL か。
 *
 * `https` の動画配信ホスト宛の `/videoplayback` だけを通す。
 */
export function isSabrEndpointUrl(url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}

	if (parsed.protocol !== 'https:') return false;

	const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
	if (!host.endsWith(MEDIA_HOST_SUFFIX)) return false;

	return parsed.pathname === MEDIA_PATH;
}

/**
 * 連番を進めた URL を作る。
 *
 * 同じ URL を繰り返し送ると、配信側から見て再送に見える。ページ側の
 * プレイヤーも 1 リクエストごとに `rn` を増やしている。
 */
export function withRequestNumber(url: string, requestNumber: number): string {
	try {
		const parsed = new URL(url);
		parsed.searchParams.set(REQUEST_NUMBER_PARAM, String(requestNumber));
		return parsed.toString();
	} catch {
		// 呼び出し側は isSabrEndpointUrl を通した URL を渡す。
		// 解析できない場合でも取得の判断を変えない
		return url;
	}
}

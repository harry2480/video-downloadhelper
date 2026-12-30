import type { MediaVariant } from '../../shared/types';
import { classifyCodecs, hasLimitedPlayback } from '../codecs';
import { isFetchableUrl } from '../media-type';
import { parseMpd } from './parser';
import type { DashAdaptationSet, DashRepresentation, ParsedMpd } from './types';

/**
 * 取得済みの MPD から、UI と保存処理が必要とする情報を取り出す。
 *
 * 副作用を持たない。取得は MediaFetcherPort の実装が担う。
 * HLS 側（`media/hls/analysis.ts`）と同じ形の結果を返し、Popup からは
 * 区別せずに扱えるようにする。
 */

const DRM_UNSUPPORTED = 'この動画は DRM で保護されているため対応していません';
const LIVE_UNSUPPORTED = 'ライブ配信の保存には未対応です';
const NO_VIDEO = '保存できる映像が見つかりませんでした';
const MULTIPLE_PERIODS = '複数の Period を持つ MPD には未対応です';

/**
 * `Representation@id` の長さの上限。
 *
 * id はメッセージに載せて Offscreen へ渡す。`shared/messages.ts` の上限を
 * 超えると要求ごと捨てられ、保存が始まらないまま「取得中」で止まる。
 */
const MAX_REPRESENTATION_ID_LENGTH = 256;

type DashAnalysis = {
	variants?: MediaVariant[];
	drm?: boolean;
	/** 秒 */
	duration?: number;
	unsupportedReason?: string;
};

type DashAnalysisError = { type: 'not-an-mpd' } | { type: 'unparsable' };

/** 保存できない理由が確定した結果。 */
function rejected(reason: string, duration: number | undefined) {
	return {
		ok: true as const,
		value: { ...(duration !== undefined && { duration }), unsupportedReason: reason },
	};
}

/**
 * 音声だけの AdaptationSet を返す。
 *
 * DASH は映像と音声を別の Representation へ分けられる。分かれている場合、
 * 1 本のファイルにするには結合（Mux）が要る。**判定と取り出しを 1 つの
 * 関数にまとめる**（片方だけ直す事故を避けるため）。
 */
export function findSeparateAudio(mpd: ParsedMpd): DashAdaptationSet | undefined {
	return mpd.adaptationSets.find((set) => set.contentType === 'audio');
}

/** 保存対象にする AdaptationSet（映像。無ければ音声）。 */
function pickPrimarySet(mpd: ParsedMpd): DashAdaptationSet | undefined {
	return (
		mpd.adaptationSets.find((set) => set.contentType === 'video') ??
		mpd.adaptationSets.find((set) => set.contentType === 'audio')
	);
}

/** 標準プレイヤーで映像が出ない形式の Representation か。 */
function isLimited(representation: DashRepresentation): boolean {
	return hasLimitedPlayback(classifyCodecs(representation.codecs).videoCodec);
}

/**
 * 画質の候補。**一覧と保存計画（`processor/dash-download.ts`）で同じものを使う。**
 * 片方だけ広いと、選べるのに保存できない画質ができる。
 *
 * 形式ごとに AdaptationSet を分ける配信がある。先頭の組が標準プレイヤーで
 * 映らない形式だけなら、映る形式の組も候補に加える。それ以外の組は
 * 早送り用や別アングルのことがあるため加えない。
 */
export function listCandidates(mpd: ParsedMpd): readonly DashRepresentation[] {
	const primary = pickPrimarySet(mpd);
	if (primary === undefined) return [];
	if (!primary.representations.every(isLimited)) return primary.representations;

	const playable = mpd.adaptationSets.find(
		(set) => set.contentType === 'video' && !set.representations.some(isLimited),
	);
	return [...primary.representations, ...(playable?.representations ?? [])];
}

/** 推定ファイルサイズ（バイト）。BANDWIDTH は bit/s なので 8 で割る。 */
function estimateSize(
	bandwidth: number | undefined,
	durationSeconds: number | undefined,
): number | undefined {
	// 再生時間が有限であることは parseIso8601Duration が保証する
	if (bandwidth === undefined || bandwidth <= 0) return undefined;
	if (durationSeconds === undefined || durationSeconds <= 0) return undefined;

	return Math.round((bandwidth / 8) * durationSeconds);
}

function toVariant(
	representation: DashRepresentation,
	url: string,
	index: number,
	duration: number | undefined,
	audioOnly: boolean,
): MediaVariant {
	const estimated = estimateSize(representation.bandwidth, duration);

	return {
		id: `v${index}`,
		// 一覧へ出す時点で id の有無と長さは確かめてある
		sourceId: representation.id,
		// **セグメントではなく Representation の id を URL 代わりに持たない。**
		// 保存対象は「初期化セグメント + セグメントの並び」であり、単一の URL では
		// 表せない。ここでは先頭セグメントの URL を代表として持ち、実際の取得は
		// 計画（processor/dash-download.ts）が MPD から組み立て直す
		url,
		...(representation.width !== undefined && { width: representation.width }),
		...(representation.height !== undefined && { height: representation.height }),
		...(representation.bandwidth !== undefined && { bandwidth: representation.bandwidth }),
		...(representation.frameRate !== undefined && { fps: representation.frameRate }),
		...classifyCodecs(representation.codecs),
		...(audioOnly && { audioOnly: true }),
		...(estimated !== undefined && { estimatedSize: estimated }),
	};
}

/**
 * MPD を解析する。
 *
 * **画質一覧は映像の AdaptationSet から作る。** 音声が別なら結合が要るが、
 * その判定は保存計画（`processor/dash-download.ts`）で行う。ここで一覧まで
 * 出さないと、対応していない理由すら表示できない。
 */
export function analyzeMpd(
	content: string,
	baseUrl: string,
): { ok: true; value: DashAnalysis } | { ok: false; error: DashAnalysisError } {
	const parsed = parseMpd(content, baseUrl);
	if (!parsed.ok) {
		// 複数 Period は「解析できない」ではなく「対応していない」。
		// 理由を出さないと、ユーザーには何も起きていないように見える
		if (parsed.error.type === 'multiple-periods') return rejected(MULTIPLE_PERIODS, undefined);

		return {
			ok: false,
			error: parsed.error.type === 'not-an-mpd' ? { type: 'not-an-mpd' } : { type: 'unparsable' },
		};
	}

	const mpd = parsed.value;
	const duration = mpd.duration;

	if (mpd.drmReason !== undefined) {
		return { ok: true, value: { drm: true, unsupportedReason: DRM_UNSUPPORTED } };
	}
	if (mpd.isLive) return rejected(LIVE_UNSUPPORTED, duration);

	const primary = pickPrimarySet(mpd);
	if (primary === undefined) return rejected(NO_VIDEO, duration);

	// **一覧に出すのは実際に保存できるものだけ。** 押せるのに保存できない
	// 状態を作らない（`media/downloadable.ts` と同じ方針）
	//
	// id が重複していると、保存側は「一意に決まらない」として必ず失敗する
	// （`processor/dash-download.ts`）。出しても選べないので先に洗い出す
	const candidates = listCandidates(mpd);
	const seenIds = new Set<string>();
	const duplicatedIds = new Set<string>();
	for (const representation of candidates) {
		if (seenIds.has(representation.id)) duplicatedIds.add(representation.id);
		seenIds.add(representation.id);
	}

	const usable: { representation: DashRepresentation; url: string }[] = [];
	for (const representation of candidates) {
		// セグメントが 1 本も無ければ、選ばせても保存の段で必ず失敗する
		if (representation.segments.length === 0) continue;

		// id が無い / 長すぎるものは選択を運べない。運べないまま一覧へ出すと、
		// 選んだのと違う画質（先頭）が保存される
		if (representation.id === '') continue;
		if (representation.id.length > MAX_REPRESENTATION_ID_LENGTH) continue;
		if (duplicatedIds.has(representation.id)) continue;

		// **スキームをここで絞る。** MPD の中身はページ側が決められるため、
		// 相対 URL の解決結果に file: や data: が現れうる
		const first = representation.initSegment?.uri ?? representation.segments[0]?.uri;
		if (first !== undefined && isFetchableUrl(first)) usable.push({ representation, url: first });
	}

	if (usable.length === 0) return rejected(NO_VIDEO, duration);

	// 高画質を先頭にする。既定で最高品質を選ばせるため（要件定義 4.4）
	const sorted = [...usable].sort(
		(a, b) =>
			// 標準プレイヤーで映らない形式は、画質が高くても既定にしない
			Number(isLimited(a.representation)) - Number(isLimited(b.representation)) ||
			(b.representation.height ?? 0) - (a.representation.height ?? 0) ||
			(b.representation.bandwidth ?? 0) - (a.representation.bandwidth ?? 0),
	);

	return {
		ok: true,
		value: {
			...(duration !== undefined && { duration }),
			variants: sorted.map((entry, index) =>
				toVariant(
					entry.representation,
					entry.url,
					index,
					duration,
					primary.contentType === 'audio',
				),
			),
		},
	};
}

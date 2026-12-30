import type { MediaVariant, TrackSample } from '../../shared/types';
import { classifyCodecs, hasLimitedPlayback } from '../codecs';
import { isFetchableUrl } from '../media-type';
import { detectPlaylistKind, parseMasterPlaylist, parseMediaPlaylist } from './parser';
import type { HlsVariantStream, ParsedMasterPlaylist, ParsedMediaPlaylist } from './types';

/**
 * 取得済みのマニフェスト文字列から、UI と保存処理が必要とする情報を取り出す。
 *
 * 副作用を持たない。取得は MediaFetcherPort の実装が担う。
 */

type HlsAnalysis = {
	variants?: MediaVariant[];
	drm?: boolean;
	/** 秒。Media Playlist を直接指していた場合のみ得られる */
	duration?: number;
	/** 映像・音声のどちらが入っているかを調べる位置。Media Playlist の場合のみ */
	trackSample?: TrackSample;
	/** 保存できない場合の理由（要件定義 2.1） */
	unsupportedReason?: string;
};

type HlsAnalysisError = { type: 'not-a-playlist' } | { type: 'unparsable' };

const DRM_UNSUPPORTED = 'この動画は DRM で保護されているため対応していません';
const LIVE_UNSUPPORTED = 'ライブ配信の保存には未対応です';

/**
 * Variant の推定ファイルサイズ（バイト）。
 *
 * BANDWIDTH は bit/s なので 8 で割る。再生時間が不明なら推定できない。
 */
export function estimateVariantSize(
	bandwidth: number | undefined,
	durationSeconds: number | undefined,
): number | undefined {
	if (bandwidth === undefined || bandwidth <= 0) return undefined;
	if (durationSeconds === undefined || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
		return undefined;
	}
	return Math.round((bandwidth / 8) * durationSeconds);
}

/** 音声だけの Variant か。CODECS に音声しか無く、解像度も無いものに限る。 */
function isAudioOnlyVariant(variant: HlsVariantStream): boolean {
	const { videoCodec, audioCodec } = classifyCodecs(variant.codecs);
	return audioCodec !== undefined && videoCodec === undefined && variant.height === undefined;
}

/**
 * 既定（先頭）にしたくないものほど大きい値。
 *
 * 画質の高さより優先する。音声だけのものや、標準プレイヤーで映像が
 * 出ないものを既定にすると「音しか撮れていない」ように見える。
 */
function defaultPenalty(variant: HlsVariantStream): number {
	if (isAudioOnlyVariant(variant)) return 2;
	return hasLimitedPlayback(classifyCodecs(variant.codecs).videoCodec) ? 1 : 0;
}

function toMediaVariants(parsed: ParsedMasterPlaylist): MediaVariant[] {
	const audioByGroup = new Map<string, string>();
	for (const rendition of parsed.audioRenditions) {
		if (rendition.uri === undefined) continue;
		if (!audioByGroup.has(rendition.groupId) || rendition.isDefault) {
			audioByGroup.set(rendition.groupId, rendition.uri);
		}
	}

	// 並べ替えは map より前に行う。BANDWIDTH は #EXT-X-STREAM-INF の必須属性で
	// この時点では必ず存在するため、既定値の分岐を持たずに済む。
	// 高画質を先頭にする。既定で最高品質を選ばせるため（要件定義 4.4）
	//
	// **スキームをここで絞る。** マニフェストの中身はページ側が決められるため、
	// 相対 URL の解決結果に file: や data: が現れうる。取得もしないし保存もしない
	return [...parsed.variants]
		.filter((variant) => isFetchableUrl(variant.uri))
		.sort(
			(a, b) =>
				defaultPenalty(a) - defaultPenalty(b) ||
				(b.height ?? 0) - (a.height ?? 0) ||
				b.bandwidth - a.bandwidth,
		)
		.map(
			(variant, index): MediaVariant => ({
				id: `v${index}`,
				url: variant.uri,
				...(variant.width !== undefined && { width: variant.width }),
				...(variant.height !== undefined && { height: variant.height }),
				bandwidth: variant.bandwidth,
				...(variant.frameRate !== undefined && { fps: variant.frameRate }),
				// CODECS は順不同。並び順で映像・音声を決めない
				...classifyCodecs(variant.codecs),
				...(isAudioOnlyVariant(variant) && { audioOnly: true }),
				// 音声だけのものに分離音声を足しても、結合する映像が無い
				...(!isAudioOnlyVariant(variant) &&
					variant.audioGroupId !== undefined &&
					audioByGroup.get(variant.audioGroupId) !== undefined && {
						audioUrl: audioByGroup.get(variant.audioGroupId),
					}),
			}),
		);
}

function analyzeMaster(parsed: ParsedMasterPlaylist): HlsAnalysis {
	if (parsed.drmReason !== undefined) {
		return { drm: true, unsupportedReason: DRM_UNSUPPORTED };
	}
	return { variants: toMediaVariants(parsed) };
}

/**
 * 中身を調べる位置を決める。
 *
 * 暗号化されたセグメントは鍵なしでは読めないため調べない。
 */
function pickTrackSample(parsed: ParsedMediaPlaylist): TrackSample | undefined {
	const first = parsed.segments[0];
	const target = first?.initSegment ?? first;
	if (target === undefined || target.key !== undefined || !isFetchableUrl(target.uri)) {
		return undefined;
	}
	return {
		url: target.uri,
		...(target.byteRange !== undefined && { offset: target.byteRange.offset }),
	};
}

function analyzeMedia(parsed: ParsedMediaPlaylist): HlsAnalysis {
	if (parsed.encryption.method === 'drm') {
		return { drm: true, unsupportedReason: DRM_UNSUPPORTED };
	}

	const duration = parsed.totalDuration > 0 ? parsed.totalDuration : undefined;

	if (parsed.isLive) {
		return { ...(duration !== undefined && { duration }), unsupportedReason: LIVE_UNSUPPORTED };
	}
	const trackSample = pickTrackSample(parsed);
	return {
		...(duration !== undefined && { duration }),
		...(trackSample !== undefined && { trackSample }),
	};
}

/**
 * Master / Media のどちらであるかを判定して解析する。
 *
 * 再フェッチした時点ではどちらか分からないため、内容から判定する。
 */
export function analyzeHlsManifest(
	content: string,
	baseUrl: string,
): { ok: true; value: HlsAnalysis } | { ok: false; error: HlsAnalysisError } {
	const kind = detectPlaylistKind(content);
	if (kind === undefined) return { ok: false, error: { type: 'not-a-playlist' } };

	if (kind === 'master') {
		const parsed = parseMasterPlaylist(content, baseUrl);
		if (!parsed.ok) return { ok: false, error: { type: 'unparsable' } };
		return { ok: true, value: analyzeMaster(parsed.value) };
	}

	const parsed = parseMediaPlaylist(content, baseUrl);
	if (!parsed.ok) return { ok: false, error: { type: 'unparsable' } };
	return { ok: true, value: analyzeMedia(parsed.value) };
}

/** 解析結果に推定サイズを反映した Variant 一覧を返す。 */
export function withEstimatedSizes(
	variants: MediaVariant[],
	durationSeconds: number | undefined,
): MediaVariant[] {
	return variants.map((variant) => {
		const estimatedSize = estimateVariantSize(variant.bandwidth, durationSeconds);
		return estimatedSize === undefined ? variant : { ...variant, estimatedSize };
	});
}

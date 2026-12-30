import { isAudioCodec, isVideoCodec } from '../codecs';

/**
 * UMP で運ばれてくる系統が映像か音声かの判定。
 *
 * **MIME タイプを第一の根拠にする。** itag（YouTube の形式番号）は表を
 * 持たないと解けず、表は増減する。配信側が MIME タイプを付けてきた場合は
 * それが最も確かで、無い場合の当てとして itag を見る。
 *
 * どちらとも判断できないものは `unknown` にする。**当て推量で映像側へ
 * 寄せない。** 音声を映像として結合すると、音の出ない動画が黙って出来る。
 */

/** 音声だけを運ぶ itag。 */
const AUDIO_ITAGS = new Set([
	139, 140, 141, 171, 172, 249, 250, 251, 256, 258, 325, 327, 328, 338, 380, 599, 600,
]);

/** 映像と音声をまとめて運ぶ itag（結合が要らない）。 */
const MUXED_ITAGS = new Set([
	18, 22, 37, 38, 43, 44, 45, 46, 59, 78, 82, 83, 84, 85, 91, 92, 93, 94, 95, 96, 100, 101, 102,
	132, 151,
]);

/** 映像だけを運ぶ itag。 */
const VIDEO_ITAGS = new Set([
	133, 134, 135, 136, 137, 138, 160, 212, 242, 243, 244, 245, 246, 247, 248, 264, 266, 271, 272,
	278, 298, 299, 302, 303, 308, 313, 315, 330, 331, 332, 333, 334, 335, 336, 337, 394, 395, 396,
	397, 398, 399, 400, 401, 402, 571, 694, 695, 696, 697, 698, 699, 700, 701, 702,
]);

export type UmpFormatKind =
	/** 映像のみ。単体では音の出ないファイルになる */
	| 'video'
	/** 音声のみ */
	| 'audio'
	/** 映像と音声の両方。1 本でそのまま再生できる */
	| 'muxed'
	| 'unknown';

/** `video/mp4; codecs="avc1.4d401f, mp4a.40.2"` の codecs を取り出す。 */
function parseCodecs(mimeType: string): string[] {
	const matched = /codecs\s*=\s*"([^"]*)"/i.exec(mimeType);
	if (matched?.[1] === undefined) return [];

	return matched[1]
		.split(',')
		.map((codec) => codec.trim())
		.filter((codec) => codec.length > 0);
}

export function classifyUmpFormat(input: { itag: number; mimeType?: string }): UmpFormatKind {
	const mimeType = input.mimeType?.trim().toLowerCase();

	if (mimeType !== undefined) {
		// **codecs を見る。** `video/mp4` でも音声を含む形式があり、
		// 種別だけで判断すると「音の出ない動画」を完成として保存してしまう
		const codecs = parseCodecs(mimeType);
		const hasVideo = codecs.some(isVideoCodec);
		const hasAudio = codecs.some(isAudioCodec);

		if (hasVideo && hasAudio) return 'muxed';
		if (hasVideo) return 'video';
		if (hasAudio) return 'audio';

		if (mimeType.startsWith('video/')) return 'video';
		if (mimeType.startsWith('audio/')) return 'audio';
	}

	if (MUXED_ITAGS.has(input.itag)) return 'muxed';
	if (VIDEO_ITAGS.has(input.itag)) return 'video';
	if (AUDIO_ITAGS.has(input.itag)) return 'audio';

	return 'unknown';
}

import { ok, type Result } from '../../shared/utils';
import type { UmpFormatId } from './messages';
import {
	decodeProtoFields,
	encodeProtoFields,
	messageField,
	type ProtoDecodeError,
	type ProtoField,
	stringField,
	varintField,
} from './protobuf';

/**
 * SABR のリクエスト本文の組み立て。
 *
 * **ゼロから作らない。** 本文には配信側が発行した設定・セッション情報が
 * 入っており、こちらでは再現できない。ページのプレイヤーが実際に送った
 * 本文を雛形として受け取り、**取得済みの範囲だけを差し替える**。
 *
 * 差し替えるのは「どこまで持っているか」（bufferedRanges）だけ。ここを
 * 空にすると先頭から、埋めるとその続きから返ってくる。品質の選択は
 * 雛形のまま残す（ページで再生していた品質がそのまま保存される）。
 */

/** VideoPlaybackAbrRequest のうち、こちらが意味を知っているフィールド番号。 */
const BUFFERED_RANGES_FIELD = 3;

/** BufferedRange のフィールド番号。 */
const BUFFERED_RANGE = {
	formatId: 1,
	startTimeMs: 2,
	durationMs: 3,
	startSegmentIndex: 4,
	endSegmentIndex: 5,
} as const;

/** FormatId のフィールド番号。 */
const FORMAT_ID = {
	itag: 1,
	lastModified: 2,
	xtags: 3,
} as const;

/** 1 系統ぶんの「ここまで持っている」の申告。 */
export type SabrBufferedRange = {
	format: UmpFormatId;
	/** 先頭からの通し。途中だけを持つ状態は作らない */
	durationMs: number;
	/** 受け取り済みの最後のセグメント番号 */
	endSegmentIndex: number;
};

function toFormatIdFields(format: UmpFormatId): ProtoField[] {
	return [
		varintField(FORMAT_ID.itag, format.itag),
		...(format.lastModified === undefined
			? []
			: [varintField(FORMAT_ID.lastModified, format.lastModified)]),
		...(format.xtags === undefined ? [] : [stringField(FORMAT_ID.xtags, format.xtags)]),
	];
}

function toBufferedRangeField(range: SabrBufferedRange): ProtoField {
	return messageField(BUFFERED_RANGES_FIELD, [
		messageField(BUFFERED_RANGE.formatId, toFormatIdFields(range.format)),
		// 先頭から連続して持っている前提。途中に穴がある状態は作らない
		varintField(BUFFERED_RANGE.startTimeMs, 0),
		varintField(BUFFERED_RANGE.durationMs, range.durationMs),
		varintField(BUFFERED_RANGE.startSegmentIndex, 1),
		varintField(BUFFERED_RANGE.endSegmentIndex, range.endSegmentIndex),
	]);
}

/**
 * 雛形から、次に送る本文を作る。
 *
 * 雛形が持っていた bufferedRanges は **必ず捨てる**。ページは再生位置まで
 * 進んだ状態で送っているため、そのまま送ると途中から返ってくる。
 */
export function buildSabrRequestBody(
	template: Uint8Array<ArrayBuffer>,
	ranges: readonly SabrBufferedRange[],
): Result<Uint8Array<ArrayBuffer>, ProtoDecodeError> {
	const decoded = decodeProtoFields(template);
	if (!decoded.ok) return decoded;

	const kept = decoded.value.filter((field) => field.number !== BUFFERED_RANGES_FIELD);

	return ok(encodeProtoFields([...kept, ...ranges.map(toBufferedRangeField)]));
}

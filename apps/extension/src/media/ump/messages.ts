import { decodeProtoFields, findBytes, findNumber, findString, type ProtoField } from './protobuf';
import { readUmpVarint } from './varint';

/**
 * UMP のパートの中身（protobuf）の解釈。
 *
 * フィールド番号は UMP / SABR の観測結果に基づく。**知らないフィールドは
 * 読まない。** 意味を取り違えると、途中までしか無いファイルを完成扱いに
 * するなど、静かに壊れた結果を作ることになる。
 *
 * 読めなかった項目は `undefined` のままにし、呼び出し側で「分からない」と
 * して扱えるようにする。既定値で埋めない。
 */

/** MediaHeader のフィールド番号。 */
const MEDIA_HEADER = {
	headerId: 1,
	itag: 3,
	lastModified: 4,
	xtags: 5,
	compressionAlgorithm: 7,
	isInitSegment: 8,
	sequenceNumber: 9,
	startMs: 11,
	durationMs: 12,
	formatId: 13,
	contentLength: 14,
} as const;

/** FormatInitializationMetadata のフィールド番号。 */
const FORMAT_INITIALIZATION = {
	formatId: 2,
	endTimeMs: 3,
	endSegmentNumber: 4,
	mimeType: 5,
	durationMs: 9,
} as const;

/** FormatId のフィールド番号。映像・音声のどちらを指すかの識別子。 */
const FORMAT_ID = {
	itag: 1,
	lastModified: 2,
	xtags: 3,
} as const;

/**
 * 映像・音声の 1 系統を指す識別子。
 *
 * itag だけでは足りない。同じ itag でも配信の更新時刻（lastModified）が
 * 違えば別の実体で、混ぜて繋ぐと再生できないファイルになる。
 */
export type UmpFormatId = {
	itag: number;
	lastModified?: number;
	xtags?: string;
};

export type UmpMediaHeader = {
	headerId: number;
	format?: UmpFormatId;
	/** 初期化セグメント（moov）。本編の前に 1 度だけ書き出す */
	isInitSegment: boolean;
	/** 何番目のセグメントか。取り直しで重複して届くため、書き出しの判定に使う */
	sequenceNumber?: number;
	startMs?: number;
	durationMs?: number;
	contentLength?: number;
	/**
	 * 圧縮の指定。0 以外は圧縮されている。
	 *
	 * 展開に対応していないため、**そのまま連結してはならない**。
	 */
	compressionAlgorithm?: number;
};

export type UmpFormatInitialization = {
	format?: UmpFormatId;
	/** `video/mp4; codecs="avc1..."` の形。映像か音声かの判定に使う */
	mimeType?: string;
	/** 最後のセグメント番号。ここまで受け取れば完結する */
	endSegmentNumber?: number;
	/** 全体の長さ（ミリ秒） */
	durationMs?: number;
};

function decodeFormatId(bytes: Uint8Array<ArrayBuffer> | undefined): UmpFormatId | undefined {
	if (bytes === undefined) return undefined;

	const decoded = decodeProtoFields(bytes);
	if (!decoded.ok) return undefined;

	const itag = findNumber(decoded.value, FORMAT_ID.itag);
	if (itag === undefined) return undefined;

	const lastModified = findNumber(decoded.value, FORMAT_ID.lastModified);
	const xtags = findString(decoded.value, FORMAT_ID.xtags);

	return {
		itag,
		...(lastModified !== undefined && { lastModified }),
		...(xtags !== undefined && { xtags }),
	};
}

/**
 * 直に載っている itag と、入れ子の FormatId のどちらからでも識別子を組む。
 *
 * 配信側はどちらの形でも送ってくる。片方だけを見ると、同じ系統を
 * 別物として二重に書き出すことになる。
 */
function pickFormatId(
	fields: readonly ProtoField[],
	nested: Uint8Array<ArrayBuffer> | undefined,
	itagField: number,
	lastModifiedField: number,
	xtagsField: number,
): UmpFormatId | undefined {
	const fromNested = decodeFormatId(nested);
	if (fromNested !== undefined) return fromNested;

	const itag = findNumber(fields, itagField);
	if (itag === undefined) return undefined;

	const lastModified = findNumber(fields, lastModifiedField);
	const xtags = findString(fields, xtagsField);

	return {
		itag,
		...(lastModified !== undefined && { lastModified }),
		...(xtags !== undefined && { xtags }),
	};
}

export function decodeMediaHeader(data: Uint8Array<ArrayBuffer>): UmpMediaHeader | undefined {
	const decoded = decodeProtoFields(data);
	if (!decoded.ok) return undefined;

	const fields = decoded.value;
	const headerId = findNumber(fields, MEDIA_HEADER.headerId);
	if (headerId === undefined) return undefined;

	const format = pickFormatId(
		fields,
		findBytes(fields, MEDIA_HEADER.formatId),
		MEDIA_HEADER.itag,
		MEDIA_HEADER.lastModified,
		MEDIA_HEADER.xtags,
	);
	const sequenceNumber = findNumber(fields, MEDIA_HEADER.sequenceNumber);
	const startMs = findNumber(fields, MEDIA_HEADER.startMs);
	const durationMs = findNumber(fields, MEDIA_HEADER.durationMs);
	const contentLength = findNumber(fields, MEDIA_HEADER.contentLength);
	const compressionAlgorithm = findNumber(fields, MEDIA_HEADER.compressionAlgorithm);

	return {
		headerId,
		...(format !== undefined && { format }),
		isInitSegment: findNumber(fields, MEDIA_HEADER.isInitSegment) === 1,
		...(sequenceNumber !== undefined && { sequenceNumber }),
		...(startMs !== undefined && { startMs }),
		...(durationMs !== undefined && { durationMs }),
		...(contentLength !== undefined && { contentLength }),
		...(compressionAlgorithm !== undefined && { compressionAlgorithm }),
	};
}

export function decodeFormatInitialization(
	data: Uint8Array<ArrayBuffer>,
): UmpFormatInitialization | undefined {
	const decoded = decodeProtoFields(data);
	if (!decoded.ok) return undefined;

	const fields = decoded.value;
	const format = decodeFormatId(findBytes(fields, FORMAT_INITIALIZATION.formatId));
	const mimeType = findString(fields, FORMAT_INITIALIZATION.mimeType);
	const endSegmentNumber = findNumber(fields, FORMAT_INITIALIZATION.endSegmentNumber);
	const durationMs =
		findNumber(fields, FORMAT_INITIALIZATION.durationMs) ??
		findNumber(fields, FORMAT_INITIALIZATION.endTimeMs);

	return {
		...(format !== undefined && { format }),
		...(mimeType !== undefined && { mimeType }),
		...(endSegmentNumber !== undefined && { endSegmentNumber }),
		...(durationMs !== undefined && { durationMs }),
	};
}

/**
 * 転送先の変更。以降のリクエストはこの URL へ送る。
 *
 * 配信は地域ごとのホストへ振られるため、最初に捕まえた URL のまま
 * 送り続けると弾かれることがある。
 */
export function decodeSabrRedirect(data: Uint8Array<ArrayBuffer>): string | undefined {
	const decoded = decodeProtoFields(data);
	if (!decoded.ok) return undefined;

	return findString(decoded.value, 1);
}

/**
 * MEDIA / MEDIA_END パートの先頭にあるヘッダー ID を読む。
 *
 * どの系統のデータかは、直前の MEDIA_HEADER とこの ID で結び付ける。
 */
export function readHeaderId(
	data: Uint8Array<ArrayBuffer>,
): { headerId: number; payload: Uint8Array<ArrayBuffer> } | undefined {
	const read = readUmpVarint(data, 0);
	if (read === undefined) return undefined;

	return { headerId: read.value, payload: data.subarray(read.size) };
}

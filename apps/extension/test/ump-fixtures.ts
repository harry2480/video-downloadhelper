import { UMP_PART } from '../src/media/ump/parts';
import {
	encodeProtoFields,
	messageField,
	type ProtoField,
	stringField,
	varintField,
} from '../src/media/ump/protobuf';

/**
 * UMP 応答の組み立て（テスト用）。
 *
 * 取得制御（`processor/ump-download.ts`）と取得の配線
 * （`offscreen/ump-assembly.ts`）の両方が同じ形の応答を必要とするため、
 * ここに置いて共有する。**実装側の読み取りとは独立に書く**ことで、
 * 読み書きが同じ勘違いを共有しないようにする。
 */

/** UMP のバリント（1〜3 バイト形式）。 */
function umpVarint(value: number): number[] {
	if (value < 0x80) return [value];
	if (value < 0x4000) return [0x80 | (value & 0x3f), value >> 6];
	return [0xc0 | (value & 0x1f), (value >> 5) & 0xff, (value >> 13) & 0xff];
}

export function umpPart(type: number, data: number[]): number[] {
	return [...umpVarint(type), ...umpVarint(data.length), ...data];
}

export function umpResponse(...parts: number[][]): Uint8Array<ArrayBuffer> {
	return new Uint8Array(parts.flat());
}

export type MediaHeaderOptions = {
	headerId: number;
	itag: number;
	lastModified?: number;
	sequenceNumber?: number;
	isInitSegment?: boolean;
	startMs?: number;
	durationMs?: number;
	compressionAlgorithm?: number;
};

export function mediaHeaderPart(options: MediaHeaderOptions): number[] {
	const fields: ProtoField[] = [varintField(1, options.headerId), varintField(3, options.itag)];
	if (options.lastModified !== undefined) fields.push(varintField(4, options.lastModified));
	if (options.compressionAlgorithm !== undefined) {
		fields.push(varintField(7, options.compressionAlgorithm));
	}
	if (options.isInitSegment === true) fields.push(varintField(8, 1));
	if (options.sequenceNumber !== undefined) fields.push(varintField(9, options.sequenceNumber));
	if (options.startMs !== undefined) fields.push(varintField(11, options.startMs));
	if (options.durationMs !== undefined) fields.push(varintField(12, options.durationMs));

	return umpPart(UMP_PART.mediaHeader, [...encodeProtoFields(fields)]);
}

export function mediaPart(headerId: number, payload: number[]): number[] {
	return umpPart(UMP_PART.media, [...umpVarint(headerId), ...payload]);
}

export function formatInitializationPart(options: {
	itag: number;
	mimeType?: string;
	endSegmentNumber?: number;
	durationMs?: number;
}): number[] {
	const fields: ProtoField[] = [messageField(2, [varintField(1, options.itag)])];
	if (options.endSegmentNumber !== undefined) fields.push(varintField(4, options.endSegmentNumber));
	if (options.mimeType !== undefined) fields.push(stringField(5, options.mimeType));
	if (options.durationMs !== undefined) fields.push(varintField(9, options.durationMs));

	return umpPart(UMP_PART.formatInitialization, [...encodeProtoFields(fields)]);
}

export function sabrRedirectPart(url: string): number[] {
	return umpPart(UMP_PART.sabrRedirect, [...encodeProtoFields([stringField(1, url)])]);
}

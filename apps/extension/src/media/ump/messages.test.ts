import { describe, expect, it } from 'vitest';
import {
	decodeFormatInitialization,
	decodeMediaHeader,
	decodeSabrRedirect,
	readHeaderId,
} from './messages';
import {
	encodeProtoFields,
	messageField,
	type ProtoField,
	stringField,
	varintField,
} from './protobuf';

/**
 * フィールド番号を取り違えると、途中までしか無いものを完成扱いにしたり、
 * 別の系統のデータを同じファイルへ混ぜたりする。**意味のある値だけを
 * 読み、読めないものは undefined のままにする**ことを確かめる。
 */
function encode(...fields: ProtoField[]): Uint8Array<ArrayBuffer> {
	return encodeProtoFields(fields);
}

describe('decodeMediaHeader', () => {
	it('直に載った itag から系統を組み立てる', () => {
		const header = decodeMediaHeader(
			encode(
				varintField(1, 5),
				varintField(3, 137),
				varintField(4, 1_700_000),
				varintField(9, 3),
				varintField(11, 6_000),
				varintField(12, 2_000),
				varintField(14, 500_000),
			),
		);

		expect(header).toEqual({
			headerId: 5,
			format: { itag: 137, lastModified: 1_700_000 },
			isInitSegment: false,
			sequenceNumber: 3,
			startMs: 6_000,
			durationMs: 2_000,
			contentLength: 500_000,
		});
	});

	it('入れ子の FormatId を優先する', () => {
		const header = decodeMediaHeader(
			encode(
				varintField(1, 1),
				varintField(3, 999),
				messageField(13, [varintField(1, 140), varintField(2, 42), stringField(3, 'x')]),
			),
		);

		expect(header?.format).toEqual({ itag: 140, lastModified: 42, xtags: 'x' });
	});

	it('初期化セグメントを見分ける', () => {
		const header = decodeMediaHeader(
			encode(varintField(1, 1), varintField(3, 137), varintField(8, 1)),
		);
		expect(header?.isInitSegment).toBe(true);
	});

	it('圧縮の指定を落とさない（そのまま連結できないため）', () => {
		const header = decodeMediaHeader(encode(varintField(1, 1), varintField(7, 1)));
		expect(header?.compressionAlgorithm).toBe(1);
	});

	it('ヘッダー ID が無ければ読めたことにしない', () => {
		expect(decodeMediaHeader(encode(varintField(3, 137)))).toBeUndefined();
	});

	it('protobuf として読めないものは undefined', () => {
		expect(decodeMediaHeader(new Uint8Array([0x0b]))).toBeUndefined();
	});
});

describe('decodeFormatInitialization', () => {
	it('MIME タイプと終わりの位置を読む', () => {
		const metadata = decodeFormatInitialization(
			encode(
				messageField(2, [varintField(1, 140)]),
				varintField(4, 120),
				stringField(5, 'audio/mp4; codecs="mp4a.40.2"'),
				varintField(9, 600_000),
			),
		);

		expect(metadata).toEqual({
			format: { itag: 140 },
			mimeType: 'audio/mp4; codecs="mp4a.40.2"',
			endSegmentNumber: 120,
			durationMs: 600_000,
		});
	});

	it('長さが無ければ終了時刻で代用する', () => {
		const metadata = decodeFormatInitialization(
			encode(messageField(2, [varintField(1, 137)]), varintField(3, 300_000)),
		);
		expect(metadata?.durationMs).toBe(300_000);
	});

	it('系統が分からないものは format を持たない', () => {
		expect(decodeFormatInitialization(encode(varintField(3, 1)))?.format).toBeUndefined();
	});
});

describe('decodeSabrRedirect', () => {
	it('転送先を読む', () => {
		const url = 'https://rr2---sn-x.googlevideo.com/videoplayback?sabr=1';
		expect(decodeSabrRedirect(encode(stringField(1, url)))).toBe(url);
	});

	it('読めないものは undefined', () => {
		expect(decodeSabrRedirect(new Uint8Array([0x0b]))).toBeUndefined();
	});
});

describe('readHeaderId', () => {
	it('先頭のヘッダー ID と残りの中身へ分ける', () => {
		const read = readHeaderId(new Uint8Array([7, 1, 2, 3]));
		expect(read?.headerId).toBe(7);
		expect([...(read?.payload ?? [])]).toEqual([1, 2, 3]);
	});

	it('空なら読めたことにしない', () => {
		expect(readHeaderId(new Uint8Array())).toBeUndefined();
	});
});

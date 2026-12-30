import { describe, expect, it } from 'vitest';
import {
	decodeProtoFields,
	encodeProtoFields,
	findBytes,
	findNumber,
	findString,
	findVarint,
	messageField,
	type ProtoField,
	stringField,
	varintField,
} from './protobuf';

/**
 * ここが壊れると、意味を知らないフィールド（署名・セッション情報）を
 * 落としたまま送ることになり、配信側に拒否される。
 * **往復して元のバイト列に戻ること**が最も重要な性質。
 */
function bytes(...values: number[]): Uint8Array<ArrayBuffer> {
	return new Uint8Array(values);
}

describe('decodeProtoFields', () => {
	it('バリントを読む', () => {
		// field 1, wire 0, value 300
		const decoded = decodeProtoFields(bytes(0x08, 0xac, 0x02));
		expect(decoded.ok && decoded.value).toEqual([{ number: 1, wire: 'varint', value: 300n }]);
	});

	it('長さ付きバイト列を読む', () => {
		// field 2, wire 2, "hi"
		const decoded = decodeProtoFields(bytes(0x12, 0x02, 0x68, 0x69));
		expect(decoded.ok && findString(decoded.value, 2)).toBe('hi');
	});

	it('固定長（32bit / 64bit）を読む', () => {
		const decoded = decodeProtoFields(bytes(0x0d, 1, 2, 3, 4, 0x11, 1, 2, 3, 4, 5, 6, 7, 8));
		expect(decoded.ok && decoded.value.map((field) => field.wire)).toEqual(['fixed32', 'fixed64']);
	});

	it('グループ（未対応のワイヤ形式）は読めたことにしない', () => {
		expect(decodeProtoFields(bytes(0x0b)).ok).toBe(false);
	});

	it('途中で切れているものを読めたことにしない', () => {
		// 長さ 5 と言いながら 1 バイトしかない
		expect(decodeProtoFields(bytes(0x12, 0x05, 0x68)).ok).toBe(false);
		// 継続ビットが立ったまま終わる
		expect(decodeProtoFields(bytes(0x08, 0x80)).ok).toBe(false);
	});

	it('フィールド番号 0 を読めたことにしない', () => {
		expect(decodeProtoFields(bytes(0x00, 0x01)).ok).toBe(false);
	});
});

describe('encodeProtoFields', () => {
	it('読んで書き戻すと元のバイト列になる', () => {
		const original = bytes(0x08, 0xac, 0x02, 0x12, 0x02, 0x68, 0x69, 0x0d, 1, 2, 3, 4);
		const decoded = decodeProtoFields(original);
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) return;

		expect(encodeProtoFields(decoded.value)).toEqual(original);
	});

	it('組み立てたフィールドを読み戻せる', () => {
		const encoded = encodeProtoFields([
			varintField(1, 7),
			stringField(2, 'あ'),
			messageField(3, [varintField(1, 42)]),
		]);

		const decoded = decodeProtoFields(encoded);
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) return;

		expect(findNumber(decoded.value, 1)).toBe(7);
		expect(findString(decoded.value, 2)).toBe('あ');

		const nested = findBytes(decoded.value, 3);
		expect(nested).toBeDefined();
		if (nested === undefined) return;

		const inner = decodeProtoFields(nested);
		expect(inner.ok && findNumber(inner.value, 1)).toBe(42);
	});
});

describe('フィールドの取り出し', () => {
	const fields: ProtoField[] = [
		{ number: 1, wire: 'varint', value: 1n },
		{ number: 1, wire: 'varint', value: 2n },
		{ number: 2, wire: 'fixed32', value: bytes(1, 2, 3, 4) },
	];

	it('同じ番号は最後の 1 つを採る（protobuf の既定の解釈）', () => {
		expect(findVarint(fields, 1)).toBe(2n);
	});

	it('ワイヤ形式が違えば取り出さない', () => {
		expect(findBytes(fields, 2)).toBeUndefined();
		expect(findVarint(fields, 2)).toBeUndefined();
	});

	it('無い番号は undefined', () => {
		expect(findNumber(fields, 9)).toBeUndefined();
		expect(findString(fields, 9)).toBeUndefined();
	});

	it('安全な整数を超える値は数値として返さない', () => {
		const huge: ProtoField[] = [{ number: 1, wire: 'varint', value: 2n ** 60n }];
		expect(findNumber(huge, 1)).toBeUndefined();
		expect(findVarint(huge, 1)).toBe(2n ** 60n);
	});
});

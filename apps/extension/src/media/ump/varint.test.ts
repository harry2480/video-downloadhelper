import { describe, expect, it } from 'vitest';
import { readUmpVarint } from './varint';

/**
 * 読み違えるとパートの区切りがずれ、応答全体の解釈が崩れる。
 * 桁の境目をひとつずつ確かめる。
 */
describe('readUmpVarint', () => {
	it('1 バイト形式（0〜127）', () => {
		expect(readUmpVarint(new Uint8Array([0]), 0)).toEqual({ value: 0, size: 1 });
		expect(readUmpVarint(new Uint8Array([127]), 0)).toEqual({ value: 127, size: 1 });
	});

	it('2 バイト形式は下位 6 ビットと後続 1 バイト', () => {
		// 0b10_000001, 0x02 → 1 + 2 * 64 = 129
		expect(readUmpVarint(new Uint8Array([0b1000_0001, 0x02]), 0)).toEqual({
			value: 129,
			size: 2,
		});
	});

	it('3 バイト形式は下位 5 ビットと後続 2 バイト（リトルエンディアン）', () => {
		// 0b110_00001, 0x02, 0x01 → 1 + (0x0102) * 32 = 8257
		expect(readUmpVarint(new Uint8Array([0b1100_0001, 0x02, 0x01]), 0)).toEqual({
			value: 1 + 0x0102 * 32,
			size: 3,
		});
	});

	it('4 バイト形式は下位 4 ビットと後続 3 バイト', () => {
		expect(readUmpVarint(new Uint8Array([0b1110_0001, 0x02, 0x00, 0x01]), 0)).toEqual({
			value: 1 + 0x010002 * 16,
			size: 4,
		});
	});

	it('5 バイト形式は先頭バイトを使わず後続 4 バイトを読む', () => {
		expect(readUmpVarint(new Uint8Array([0b1111_1111, 0x01, 0x00, 0x00, 0x02]), 0)).toEqual({
			value: 0x02000001,
			size: 5,
		});
	});

	it('指定位置から読む', () => {
		expect(readUmpVarint(new Uint8Array([0xff, 0xff, 5]), 2)).toEqual({ value: 5, size: 1 });
	});

	it('足りなければ読めたことにしない', () => {
		expect(readUmpVarint(new Uint8Array([]), 0)).toBeUndefined();
		expect(readUmpVarint(new Uint8Array([0b1000_0001]), 0)).toBeUndefined();
		expect(readUmpVarint(new Uint8Array([0b1111_1111, 1, 2]), 0)).toBeUndefined();
		expect(readUmpVarint(new Uint8Array([1]), 1)).toBeUndefined();
	});
});

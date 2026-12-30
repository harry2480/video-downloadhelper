import { describe, expect, it } from 'vitest';
import { decodeBase64, encodeBase64 } from './base64';

describe('base64', () => {
	it('往復して元へ戻る', () => {
		const bytes = new Uint8Array([0, 1, 127, 128, 255, 42]);
		expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
	});

	it('大きな入力でも変換できる（分割して処理する）', () => {
		const bytes = new Uint8Array(100_000).map((_, index) => index % 256);
		expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
	});

	it('空の入力', () => {
		expect(encodeBase64(new Uint8Array())).toBe('');
		expect(decodeBase64('')).toEqual(new Uint8Array());
	});

	it('base64 でない文字列は読めたことにしない', () => {
		expect(decodeBase64('***')).toBeUndefined();
		expect(decodeBase64('YQ')).toBeUndefined();
		expect(decodeBase64('あいうえ')).toBeUndefined();
	});
});

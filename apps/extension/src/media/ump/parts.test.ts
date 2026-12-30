import { describe, expect, it } from 'vitest';
import { parseUmpParts, UMP_PART } from './parts';

/** テスト用に UMP のバリントを書く（1〜3 バイト形式）。 */
function umpVarint(value: number): number[] {
	if (value < 0x80) return [value];
	if (value < 0x4000) return [0x80 | (value & 0x3f), value >> 6];
	return [0xc0 | (value & 0x1f), (value >> 5) & 0xff, (value >> 13) & 0xff];
}

function part(type: number, data: number[]): number[] {
	return [...umpVarint(type), ...umpVarint(data.length), ...data];
}

describe('parseUmpParts', () => {
	it('種別と中身へ切り分ける', () => {
		const bytes = new Uint8Array([
			...part(UMP_PART.mediaHeader, [1, 2]),
			...part(UMP_PART.media, [3, 4, 5]),
		]);

		const parsed = parseUmpParts(bytes);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		expect(parsed.value.map((item) => item.type)).toEqual([UMP_PART.mediaHeader, UMP_PART.media]);
		expect([...(parsed.value[1]?.data ?? [])]).toEqual([3, 4, 5]);
	});

	it('知らない種別も中身ごと残す（読み飛ばせるようにする）', () => {
		const parsed = parseUmpParts(new Uint8Array(part(9_999, [1])));
		expect(parsed.ok && parsed.value[0]?.type).toBe(9_999);
	});

	it('長い中身（2 バイト以上の長さ）も読める', () => {
		const payload = Array.from({ length: 5_000 }, (_, index) => index % 256);
		const parsed = parseUmpParts(new Uint8Array(part(UMP_PART.media, payload)));
		expect(parsed.ok && parsed.value[0]?.data.length).toBe(5_000);
	});

	it('空の応答は空の並びになる', () => {
		const parsed = parseUmpParts(new Uint8Array());
		expect(parsed.ok && parsed.value).toEqual([]);
	});

	it('途中で切れていたら、読めたところまでを返さない', () => {
		// 長さ 10 と言いながら 2 バイトしかない
		const truncated = new Uint8Array([...umpVarint(UMP_PART.media), ...umpVarint(10), 1, 2]);
		expect(parseUmpParts(truncated)).toEqual({ ok: false, error: { type: 'truncated' } });

		// 長さが書かれる前に終わっている
		expect(parseUmpParts(new Uint8Array(umpVarint(UMP_PART.media))).ok).toBe(false);
	});
});

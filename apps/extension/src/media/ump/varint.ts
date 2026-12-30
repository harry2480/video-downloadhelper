/**
 * UMP のバリント。
 *
 * **protobuf のバリントとは別物。** UMP は先頭バイトの上位ビットで全体の
 * バイト数を表し、残りのビットと後続バイト（リトルエンディアン）を繋いで
 * 値にする。同じ「varint」でも桁の並べ方が違うため、protobuf 用の読み取りを
 * 流用すると静かに別の値を読む。
 *
 * 仕様: https://github.com/gsuberland/UMP_Format
 */

export type UmpVarint = {
	value: number;
	/** この値が占めたバイト数（1〜5） */
	size: number;
};

/**
 * 先頭バイトから全体のバイト数を求める。
 *
 * 上位から連続する 1 の数 + 1。5 バイト目まで（先頭が `1111xxxx`）で打ち止め。
 */
function varintSize(prefix: number): number {
	for (let bit = 0; bit < 4; bit += 1) {
		if ((prefix & (0b1000_0000 >> bit)) === 0) return bit + 1;
	}
	return 5;
}

/**
 * `offset` から 1 つ読む。足りなければ `undefined`。
 *
 * **途中で切れた応答を「読めた」ことにしない。** UMP はパートの長さを
 * この値で持つため、読み違えるとその後ろが全部ずれる。
 */
export function readUmpVarint(bytes: Uint8Array, offset: number): UmpVarint | undefined {
	const prefix = bytes[offset];
	if (prefix === undefined) return undefined;

	const size = varintSize(prefix);
	if (offset + size > bytes.length) return undefined;

	// 5 バイト形式では先頭バイトのビットは使わない。後続 4 バイトがそのまま値
	if (size === 5) {
		let value = 0;
		for (let index = 4; index >= 1; index -= 1) value = value * 256 + (bytes[offset + index] ?? 0);
		return { value, size };
	}

	// 後続バイトはリトルエンディアン。先頭バイトの下位ビットが最下位側に来る
	const shift = 8 - size;
	let high = 0;
	for (let index = size - 1; index >= 1; index -= 1)
		high = high * 256 + (bytes[offset + index] ?? 0);

	return { value: (prefix & ((1 << shift) - 1)) + high * 2 ** shift, size };
}

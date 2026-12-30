import { err, ok, type Result } from '../../shared/utils';
import { readUmpVarint } from './varint';

/**
 * UMP（`application/vnd.yt-ump`）の分解。
 *
 * 応答は「種別・長さ・中身」の 3 つ組を並べたもので、1 回の応答に
 * 映像・音声・制御情報が混ざって入る。ここでは種別と中身のバイト列へ
 * 切り分けるところまでを行い、中身の解釈は `messages.ts` が担う。
 *
 * 仕様: https://github.com/gsuberland/UMP_Format
 */

/**
 * 扱うパートの種別。
 *
 * 知らない種別は読み飛ばす。**知らないものを失敗にしない。** 配信側は
 * こちらが使わない制御情報（帯域計測の指示など）も同じ応答に載せてくる。
 */
export const UMP_PART = {
	mediaHeader: 20,
	media: 21,
	mediaEnd: 22,
	formatInitialization: 42,
	sabrRedirect: 43,
	sabrError: 44,
} as const;

export type UmpPart = {
	type: number;
	data: Uint8Array<ArrayBuffer>;
};

export type UmpParseError = {
	/** 途中で切れている。読めたところまでを使わない */
	type: 'truncated';
};

/**
 * 応答をパートの並びへ分解する。
 *
 * **中途半端に読めたぶんを返さない。** 長さが足りないということは、
 * 通信が切れたか別形式かのどちらかで、続きの解釈は当てにならない。
 */
export function parseUmpParts(bytes: Uint8Array<ArrayBuffer>): Result<UmpPart[], UmpParseError> {
	const parts: UmpPart[] = [];
	let offset = 0;

	while (offset < bytes.length) {
		const type = readUmpVarint(bytes, offset);
		if (type === undefined) return err({ type: 'truncated' });
		offset += type.size;

		const size = readUmpVarint(bytes, offset);
		if (size === undefined) return err({ type: 'truncated' });
		offset += size.size;

		if (offset + size.value > bytes.length) return err({ type: 'truncated' });

		parts.push({ type: type.value, data: bytes.subarray(offset, offset + size.value) });
		offset += size.value;
	}

	return ok(parts);
}

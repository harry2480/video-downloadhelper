import { err, ok, type Result } from '../../shared/utils';

/**
 * protobuf の最小限の読み書き。
 *
 * **スキーマを持たない。** SABR のリクエスト本文には、こちらが意味を知らない
 * フィールド（署名付きの設定・セッション情報）が大量に入っている。
 * 意味を知っているフィールドだけを差し替えて、それ以外は**受け取った形の
 * まま書き戻す**必要があるため、フィールド番号とワイヤ形式だけを見る
 * 汎用の表現にしている。
 *
 * ライブラリを足さないのは、ここで必要なのが可変長整数と長さ付きバイト列の
 * 2 つだけで、生成コードを持ち込むほどの量ではないため。
 */

/** 未知のフィールドも失わずに持つための表現。 */
export type ProtoField =
	| { number: number; wire: 'varint'; value: bigint }
	| { number: number; wire: 'fixed64'; value: Uint8Array<ArrayBuffer> }
	| { number: number; wire: 'bytes'; value: Uint8Array<ArrayBuffer> }
	| { number: number; wire: 'fixed32'; value: Uint8Array<ArrayBuffer> };

export type ProtoDecodeError = { type: 'invalid-protobuf' };

/** 1 メッセージあたりのフィールド数の上限。壊れた入力で回り続けないための歯止め。 */
const MAX_FIELDS = 10_000;

/**
 * バリントを 1 つ読む（protobuf 形式。7 ビットずつ、最上位ビットが継続の印）。
 */
function readVarint(
	bytes: Uint8Array,
	offset: number,
): { value: bigint; next: number } | undefined {
	let value = 0n;
	let shift = 0n;

	for (let index = offset; index < bytes.length; index += 1) {
		const byte = bytes[index] ?? 0;
		value += BigInt(byte & 0x7f) << shift;

		if ((byte & 0x80) === 0) return { value, next: index + 1 };

		shift += 7n;
		// 64bit を超える長さは不正。無限に読み続けない
		if (shift > 63n) return undefined;
	}

	return undefined;
}

function writeVarint(value: bigint, into: number[]): void {
	let remaining = value;
	for (;;) {
		const byte = Number(remaining & 0x7fn);
		remaining >>= 7n;
		if (remaining === 0n) {
			into.push(byte);
			return;
		}
		into.push(byte | 0x80);
	}
}

/**
 * メッセージをフィールドの並びへ分解する。
 *
 * グループ（ワイヤ形式 3 / 4）は扱わない。使われていれば読めないものとして
 * 失敗させる。**読めないまま書き戻すと壊れた本文を送ることになる。**
 */
export function decodeProtoFields(
	bytes: Uint8Array<ArrayBuffer>,
): Result<ProtoField[], ProtoDecodeError> {
	const fields: ProtoField[] = [];
	let offset = 0;

	while (offset < bytes.length) {
		if (fields.length >= MAX_FIELDS) return err({ type: 'invalid-protobuf' });

		const key = readVarint(bytes, offset);
		if (key === undefined) return err({ type: 'invalid-protobuf' });

		const number = Number(key.value >> 3n);
		const wire = Number(key.value & 0x7n);
		if (number <= 0) return err({ type: 'invalid-protobuf' });
		offset = key.next;

		if (wire === 0) {
			const read = readVarint(bytes, offset);
			if (read === undefined) return err({ type: 'invalid-protobuf' });
			fields.push({ number, wire: 'varint', value: read.value });
			offset = read.next;
			continue;
		}

		if (wire === 1 || wire === 5) {
			const width = wire === 1 ? 8 : 4;
			if (offset + width > bytes.length) return err({ type: 'invalid-protobuf' });
			fields.push({
				number,
				wire: wire === 1 ? 'fixed64' : 'fixed32',
				value: bytes.slice(offset, offset + width),
			});
			offset += width;
			continue;
		}

		if (wire !== 2) return err({ type: 'invalid-protobuf' });

		const length = readVarint(bytes, offset);
		if (length === undefined) return err({ type: 'invalid-protobuf' });

		const size = Number(length.value);
		if (!Number.isSafeInteger(size) || length.next + size > bytes.length) {
			return err({ type: 'invalid-protobuf' });
		}

		fields.push({ number, wire: 'bytes', value: bytes.slice(length.next, length.next + size) });
		offset = length.next + size;
	}

	return ok(fields);
}

/** フィールドの並びをメッセージへ戻す。並び順はそのまま保つ。 */
export function encodeProtoFields(fields: readonly ProtoField[]): Uint8Array<ArrayBuffer> {
	const out: number[] = [];

	for (const field of fields) {
		const wireType = WIRE_TYPES[field.wire];
		writeVarint((BigInt(field.number) << 3n) | BigInt(wireType), out);

		if (field.wire === 'varint') {
			writeVarint(field.value, out);
			continue;
		}
		if (field.wire === 'bytes') writeVarint(BigInt(field.value.length), out);

		for (const byte of field.value) out.push(byte);
	}

	return new Uint8Array(out);
}

const WIRE_TYPES: Record<ProtoField['wire'], number> = {
	varint: 0,
	fixed64: 1,
	bytes: 2,
	fixed32: 5,
};

/**
 * 同じ番号のフィールドは **最後の 1 つ** を採る（protobuf の既定の解釈）。
 */
function findLast(fields: readonly ProtoField[], number: number): ProtoField | undefined {
	let found: ProtoField | undefined;
	for (const field of fields) {
		if (field.number === number) found = field;
	}
	return found;
}

export function findVarint(fields: readonly ProtoField[], number: number): bigint | undefined {
	const field = findLast(fields, number);
	return field?.wire === 'varint' ? field.value : undefined;
}

export function findBytes(
	fields: readonly ProtoField[],
	number: number,
): Uint8Array<ArrayBuffer> | undefined {
	const field = findLast(fields, number);
	return field?.wire === 'bytes' ? field.value : undefined;
}

/**
 * 文字列として読む。
 *
 * 不正な UTF-8 は置換文字になるため、**表示や判定に使う前に呼び出し側で
 * 妥当性を確かめること**。ここでは形式の判定だけを行う。
 */
export function findString(fields: readonly ProtoField[], number: number): string | undefined {
	const bytes = findBytes(fields, number);
	if (bytes === undefined) return undefined;
	return new TextDecoder().decode(bytes);
}

/**
 * 数値として扱える範囲のバリントだけを返す。
 *
 * バイト数や時刻に使うため、桁あふれした値を黙って丸めない。
 */
export function findNumber(fields: readonly ProtoField[], number: number): number | undefined {
	const value = findVarint(fields, number);
	if (value === undefined) return undefined;

	const asNumber = Number(value);
	return Number.isSafeInteger(asNumber) ? asNumber : undefined;
}

/** 数値のフィールドを組み立てる。 */
export function varintField(number: number, value: number): ProtoField {
	return { number, wire: 'varint', value: BigInt(Math.trunc(value)) };
}

/** 文字列のフィールドを組み立てる。 */
export function stringField(number: number, value: string): ProtoField {
	return { number, wire: 'bytes', value: new TextEncoder().encode(value) };
}

/** 入れ子のメッセージをフィールドとして包む。 */
export function messageField(number: number, fields: readonly ProtoField[]): ProtoField {
	return { number, wire: 'bytes', value: encodeProtoFields(fields) };
}

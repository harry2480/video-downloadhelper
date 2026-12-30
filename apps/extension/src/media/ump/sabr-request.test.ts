import { describe, expect, it } from 'vitest';
import {
	decodeProtoFields,
	encodeProtoFields,
	findBytes,
	findNumber,
	messageField,
	stringField,
	varintField,
} from './protobuf';
import { buildSabrRequestBody } from './sabr-request';

/**
 * 雛形には配信側が発行した設定が入っており、こちらでは再現できない。
 * **落とさずに書き戻すこと**と、**取得済みの範囲だけを差し替えること**を確かめる。
 */
const UNKNOWN_CONFIG = stringField(5, 'ustreamer-config');
const UNKNOWN_CONTEXT = messageField(19, [varintField(1, 42)]);

function template(...extra: Parameters<typeof encodeProtoFields>[0]): Uint8Array<ArrayBuffer> {
	return encodeProtoFields([UNKNOWN_CONFIG, ...extra, UNKNOWN_CONTEXT]);
}

describe('buildSabrRequestBody', () => {
	it('知らないフィールドをそのまま残す', () => {
		const built = buildSabrRequestBody(template(), []);
		expect(built.ok).toBe(true);
		if (!built.ok) return;

		const decoded = decodeProtoFields(built.value);
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) return;

		expect(decoded.value.map((field) => field.number)).toEqual([5, 19]);
	});

	it('雛形が持っていた取得済み範囲は捨てる（先頭から取り直すため）', () => {
		const withRange = template(messageField(3, [varintField(2, 60_000)]));

		const built = buildSabrRequestBody(withRange, []);
		expect(built.ok).toBe(true);
		if (!built.ok) return;

		const decoded = decodeProtoFields(built.value);
		expect(decoded.ok && decoded.value.some((field) => field.number === 3)).toBe(false);
	});

	it('取得済みの範囲を積む', () => {
		const built = buildSabrRequestBody(template(), [
			{ format: { itag: 137, lastModified: 42 }, durationMs: 8_000, endSegmentIndex: 4 },
		]);
		expect(built.ok).toBe(true);
		if (!built.ok) return;

		const decoded = decodeProtoFields(built.value);
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) return;

		const range = findBytes(decoded.value, 3);
		expect(range).toBeDefined();
		if (range === undefined) return;

		const fields = decodeProtoFields(range);
		expect(fields.ok).toBe(true);
		if (!fields.ok) return;

		expect(findNumber(fields.value, 2)).toBe(0);
		expect(findNumber(fields.value, 3)).toBe(8_000);
		expect(findNumber(fields.value, 4)).toBe(1);
		expect(findNumber(fields.value, 5)).toBe(4);

		const formatId = findBytes(fields.value, 1);
		expect(formatId).toBeDefined();
		if (formatId === undefined) return;

		const format = decodeProtoFields(formatId);
		expect(format.ok && findNumber(format.value, 1)).toBe(137);
		expect(format.ok && findNumber(format.value, 2)).toBe(42);
	});

	it('読めない雛形は組み立てない', () => {
		expect(buildSabrRequestBody(new Uint8Array([0x0b]), []).ok).toBe(false);
	});
});

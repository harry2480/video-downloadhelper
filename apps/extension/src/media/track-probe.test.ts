import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { probeTracks } from './track-probe';

const fixture = (name: string) =>
	new Uint8Array(readFileSync(new URL(`../../test/fixtures/pages/${name}`, import.meta.url)));

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const u32 = (value: number) => [
	(value >>> 24) & 0xff,
	(value >>> 16) & 0xff,
	(value >>> 8) & 0xff,
	value & 0xff,
];

/** 種類と中身から箱を作る。`size` で見出しの大きさだけを偽れる。 */
function box(type: string, body: number[] = [], size = body.length + 8): number[] {
	return [...u32(size), ...ascii(type), ...body];
}
const track = (handler: string) =>
	box('trak', box('mdia', box('hdlr', [...u32(0), ...u32(0), ...ascii(handler)])));
const moov = (...handlers: string[]) => box('moov', handlers.flatMap(track));
const FTYP = box('ftyp', ascii('isom'));

/** 表を 1 つ載せた TS パケット。 */
function packet(
	pid: number,
	table: number[],
	options: { length?: number; adaptation?: number } = {},
) {
	const { length = table.length + 1, adaptation } = options;
	const head = [0x47, 0x40 | (pid >> 8), pid & 0xff, adaptation === undefined ? 0x10 : 0x30];
	const field = adaptation === undefined ? [] : [adaptation, ...Array(adaptation).fill(0xff)];
	const section = [0x00, 0xb0 | (length >> 8), length & 0xff, ...table.slice(0), 0, 0, 0, 0];
	const bytes = [...head, ...field, 0x00, ...section];
	return [...bytes, ...Array(Math.max(0, 188 - bytes.length)).fill(0xff)].slice(0, 188);
}
const PMT_PID = 0x100;
const section = (body: number[]) => [0, 1, 0xc1, 0, 0, ...body];
const pat = (...programs: number[][]) => {
	const table = section(programs.flat());
	return packet(0, table, { length: table.length + 4 });
};
const PROGRAM = [0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff];
const pmt = (types: number[], options: { length?: number; adaptation?: number } = {}) => {
	const table = section([0xe1, 0, 0xf0, 0, ...types.flatMap((type) => [type, 0xe1, 1, 0xf0, 0])]);
	return packet(PMT_PID, table, { length: table.length + 4, ...options });
};
const probe = (...parts: number[][]) => probeTracks(new Uint8Array(parts.flat()));

describe('実際のファイル', () => {
	it.each([
		['hls/av-video.ts', 'video-only'],
		['hls/hevc-video.ts', 'video-only'],
		['hls/av-audio.ts', 'audio-only'],
		['dash/av-video.mp4', 'video-only'],
		['dash/av-audio.m4a', 'audio-only'],
	])('%s を %s と判定する', (name, kind) => {
		expect(probeTracks(fixture(name))).toEqual({ type: 'known', kind });
	});
});

describe('TS', () => {
	it('映像と音声の両方があれば muxed', () => {
		expect(probe(pat(PROGRAM), pmt([0x1b, 0x0f]))).toEqual({ type: 'known', kind: 'muxed' });
	});

	it('ネットワーク情報や関係のないパケットを読み飛ばす', () => {
		const other = packet(0x1ff, section([]));
		expect(probe(other, pat([0, 0, 0xe0, 0x10], PROGRAM), pmt([0x0f], { adaptation: 3 }))).toEqual({
			type: 'known',
			kind: 'audio-only',
		});
	});

	it('種類が分からない系統だけなら判断しない', () => {
		expect(probe(pat(PROGRAM), pmt([0x06]))).toEqual({ type: 'unknown' });
	});

	it('表が途中で切れていて片方しか見えなければ判断しない', () => {
		expect(probe(pat(PROGRAM), pmt([0x0f], { length: 400 }))).toEqual({ type: 'unknown' });
		expect(probe(pat(PROGRAM), pmt([0x0f, 0x1b], { length: 400 }))).toEqual({
			type: 'known',
			kind: 'muxed',
		});
	});

	it('PMT が無い・途中で壊れているものは判断しない', () => {
		expect(probe(pat([0, 0, 0xe0, 0x10]), pmt([0x1b]))).toEqual({ type: 'unknown' });
		expect(probe(pat(PROGRAM), pat(PROGRAM), Array(188).fill(0))).toEqual({ type: 'unknown' });
	});

	it('表の先頭を含まないパケットを読まない', () => {
		const continued = pat(PROGRAM);
		continued[1] = 0;
		const outOfRange = pat(PROGRAM);
		outOfRange[4] = 0xff;
		expect(probe(continued, outOfRange)).toEqual({ type: 'unknown' });
	});
});

describe('音声だけのセグメント', () => {
	it.each([
		['AAC', [0xff, 0xf1]],
		['AC-3', [0x0b, 0x77]],
	])('%s を音声のみと判定する', (_, head) => {
		expect(probe(head, Array(20).fill(0))).toEqual({ type: 'known', kind: 'audio-only' });
	});

	it('先頭の ID3 タグを飛ばす', () => {
		const id3 = [...ascii('ID3'), 4, 0, 0, 0, 0, 0, 5, 1, 2, 3, 4, 5];
		expect(probe(id3, [0xff, 0xf1, 0, 0])).toEqual({ type: 'known', kind: 'audio-only' });
		expect(probe(id3)).toEqual({ type: 'unknown' });
	});
});

describe('MP4', () => {
	it('映像と音声の両方があれば muxed', () => {
		expect(probe(FTYP, moov('vide', 'soun'))).toEqual({ type: 'known', kind: 'muxed' });
	});

	it('字幕だけなら判断しない', () => {
		expect(probe(FTYP, moov('text'))).toEqual({ type: 'unknown' });
	});

	it('索引が途中で切れていたら、索引全体を求める', () => {
		const cut = [...FTYP, ...moov('vide')].slice(0, 30);
		expect(probe(cut)).toEqual({
			type: 'need-more',
			offset: FTYP.length,
			length: moov('vide').length,
		});
	});

	it('索引が大きすぎれば諦める', () => {
		expect(probe(FTYP, box('moov', [], 100_000_000))).toEqual({ type: 'unknown' });
	});

	it('本体が索引より前にあれば、その先を求める', () => {
		expect(probe(FTYP, box('mdat', [1, 2], 5_000_000))).toMatchObject({
			type: 'need-more',
			offset: FTYP.length + 5_000_000,
		});
	});

	it('64 ビットの大きさを読む', () => {
		const large = [...u32(1), ...ascii('mdat'), ...u32(1), ...u32(0)];
		expect(probe(large)).toMatchObject({ type: 'need-more', offset: 2 ** 32 });
		expect(probe(large.slice(0, 12))).toEqual({ type: 'unknown' });
	});

	it('末尾まで続く本体の後ろは求めない', () => {
		expect(probe(FTYP, box('mdat', [1], 0))).toEqual({ type: 'unknown' });
	});

	it('壊れた箱・索引を持たない断片・空の入力は判断しない', () => {
		expect(probe(box('ftyp', [], 4))).toEqual({ type: 'unknown' });
		expect(probe(box('moof', [1, 2, 3]))).toEqual({ type: 'unknown' });
		expect(probe([])).toEqual({ type: 'unknown' });
		// 子の大きさが壊れていても終わること
		expect(probe(box('moov', box('trak', [], 2)))).toEqual({ type: 'unknown' });
	});
});

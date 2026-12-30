import type { TrackKind } from '../shared/types';

/**
 * ファイルの先頭から、映像と音声のどちらが入っているかを調べる。
 *
 * 映像と音声を分けて配信するサイトでは、音声だけのプレイリストやファイルも
 * 動画と同じ形式で検出される。URL や Content-Type では区別できないため、
 * 中身のヘッダーを読む。**判断できないものは推測せず `unknown` を返す。**
 *
 * 入力はページ側が決められるバイト列。長さの値を信用せず、必ず範囲を確かめる。
 */

type TrackProbeResult =
	| { type: 'known'; kind: TrackKind }
	/** 続きを読めば分かる。`offset` は渡したバイト列の先頭からの位置 */
	| { type: 'need-more'; offset: number; length: number }
	| { type: 'unknown' };

const UNKNOWN: TrackProbeResult = { type: 'unknown' };

/** moov を取り直すときの上限。長い動画では索引だけで数 MB になる。 */
const MAX_MOOV_BYTES = 4 * 1024 * 1024;

/** 次の箱を探すときに読む長さ。箱の種類と大きさが分かれば足りる。 */
const NEXT_BOX_BYTES = 64 * 1024;

export function probeTracks(bytes: Uint8Array): TrackProbeResult {
	const body = skipId3(bytes);
	if (body === undefined) return UNKNOWN;

	if (isTransportStream(body)) return probeTransportStream(body);
	if (isPackedAudio(body)) return { type: 'known', kind: 'audio-only' };
	// 位置を呼び出し側へ返すため、元のバイト列のまま渡す
	return probeMp4(bytes);
}

function toResult(hasVideo: boolean, hasAudio: boolean): TrackProbeResult {
	if (hasVideo && hasAudio) return { type: 'known', kind: 'muxed' };
	if (hasVideo) return { type: 'known', kind: 'video-only' };
	if (hasAudio) return { type: 'known', kind: 'audio-only' };
	return UNKNOWN;
}

/** 範囲外は 0 として読む。長さの検証は呼び出し側で行う。 */
function byteAt(bytes: Uint8Array, index: number): number {
	return bytes[index] ?? 0;
}

function uint32(bytes: Uint8Array, offset: number): number {
	return (
		byteAt(bytes, offset) * 0x1000000 +
		byteAt(bytes, offset + 1) * 0x10000 +
		byteAt(bytes, offset + 2) * 0x100 +
		byteAt(bytes, offset + 3)
	);
}

function fourCc(bytes: Uint8Array, offset: number): string {
	return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

// --- 音声だけのセグメント（RFC 8216 3.4 の Packed Audio） ---

/** 先頭の ID3 タグを飛ばす。タグが手元のバイト列に収まらなければ undefined。 */
function skipId3(bytes: Uint8Array): Uint8Array | undefined {
	if (fourCc(bytes, 0).slice(0, 3) !== 'ID3') return bytes;

	// 大きさは 7 ビットずつ 4 バイト
	const size =
		((byteAt(bytes, 6) & 0x7f) << 21) |
		((byteAt(bytes, 7) & 0x7f) << 14) |
		((byteAt(bytes, 8) & 0x7f) << 7) |
		(byteAt(bytes, 9) & 0x7f);
	const end = 10 + size;
	return end < bytes.length ? bytes.subarray(end) : undefined;
}

/** ADTS（AAC）・MP3・AC-3 の同期語で始まるか。 */
function isPackedAudio(bytes: Uint8Array): boolean {
	const first = byteAt(bytes, 0);
	const second = byteAt(bytes, 1);
	return (first === 0xff && (second & 0xe0) === 0xe0) || (first === 0x0b && second === 0x77);
}

// --- MPEG-2 TS（ISO/IEC 13818-1） ---

const TS_PACKET_BYTES = 188;
const TS_SYNC = 0x47;

const TS_VIDEO_TYPES = new Set([0x01, 0x02, 0x10, 0x1b, 0x20, 0x24, 0x33, 0x42, 0xdb, 0xea]);
const TS_AUDIO_TYPES = new Set([
	0x03, 0x04, 0x0f, 0x11, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0xc1, 0xc2, 0xcf,
]);

function isTransportStream(bytes: Uint8Array): boolean {
	return (
		bytes.length >= TS_PACKET_BYTES * 2 &&
		bytes[0] === TS_SYNC &&
		bytes[TS_PACKET_BYTES] === TS_SYNC
	);
}

/** PAT から PMT の位置を引き、PMT に書かれた系統の種類を見る。 */
function probeTransportStream(bytes: Uint8Array): TrackProbeResult {
	let pmtPid: number | undefined;

	for (let start = 0; start + TS_PACKET_BYTES <= bytes.length; start += TS_PACKET_BYTES) {
		const packet = bytes.subarray(start, start + TS_PACKET_BYTES);
		if (packet[0] !== TS_SYNC) return UNKNOWN;

		const pid = ((byteAt(packet, 1) & 0x1f) << 8) | byteAt(packet, 2);
		if (pid !== 0 && pid !== pmtPid) continue;

		const section = readSection(packet);
		if (section === undefined) continue;

		if (pid === 0) pmtPid = readPmtPid(section.body) ?? pmtPid;
		else return readPmt(section);
	}

	return UNKNOWN;
}

type TsSection = {
	body: Uint8Array;
	/** 1 パケットに収まらず、続きが別のパケットにあるか */
	truncated: boolean;
};

/** パケットから表の本体（CRC を除く）を取り出す。表の先頭を含まなければ undefined。 */
function readSection(packet: Uint8Array): TsSection | undefined {
	const startsUnit = (byteAt(packet, 1) & 0x40) !== 0;
	const control = byteAt(packet, 3) & 0x30;
	if (!startsUnit || (control & 0x10) === 0) return undefined;

	const adaptation = (control & 0x20) !== 0 ? 1 + byteAt(packet, 4) : 0;
	const pointerAt = 4 + adaptation;
	const start = pointerAt + 1 + byteAt(packet, pointerAt);
	if (start + 3 > packet.length) return undefined;

	const length = ((byteAt(packet, start + 1) & 0x0f) << 8) | byteAt(packet, start + 2);
	const end = start + 3 + length - 4;
	return {
		body: packet.subarray(start, Math.max(start, Math.min(end, packet.length))),
		truncated: end > packet.length,
	};
}

function readPmtPid(pat: Uint8Array): number | undefined {
	for (let at = 8; at + 4 <= pat.length; at += 4) {
		const program = (byteAt(pat, at) << 8) | byteAt(pat, at + 1);
		// 0 番はネットワーク情報で、番組ではない
		if (program !== 0) return ((byteAt(pat, at + 2) & 0x1f) << 8) | byteAt(pat, at + 3);
	}
	return undefined;
}

function readPmt({ body, truncated }: TsSection): TrackProbeResult {
	const infoLength = ((byteAt(body, 10) & 0x0f) << 8) | byteAt(body, 11);
	let hasVideo = false;
	let hasAudio = false;

	let at = 12 + infoLength;
	while (at + 5 <= body.length) {
		const type = byteAt(body, at);
		if (TS_VIDEO_TYPES.has(type)) hasVideo = true;
		if (TS_AUDIO_TYPES.has(type)) hasAudio = true;
		at += 5 + (((byteAt(body, at + 3) & 0x0f) << 8) | byteAt(body, at + 4));
	}

	// 途中までしか読めていないなら、両方見つかった場合だけ確かと言える
	if (truncated && !(hasVideo && hasAudio)) return UNKNOWN;
	return toResult(hasVideo, hasAudio);
}

// --- MP4（ISO/IEC 14496-12） ---

type Mp4Box = { type: string; start: number; bodyStart: number; end: number };

/** `offset` にある箱の見出しを読む。壊れていれば undefined。 */
function readBox(bytes: Uint8Array, offset: number, limit: number): Mp4Box | undefined {
	if (offset + 8 > limit || offset + 8 > bytes.length) return undefined;

	let size = uint32(bytes, offset);
	let header = 8;
	if (size === 1) {
		if (offset + 16 > bytes.length) return undefined;
		size = uint32(bytes, offset + 8) * 2 ** 32 + uint32(bytes, offset + 12);
		header = 16;
	} else if (size === 0) {
		// 0 は「末尾まで」
		size = limit - offset;
	}
	if (size < header || !Number.isSafeInteger(size)) return undefined;

	return {
		type: fourCc(bytes, offset + 4),
		start: offset,
		bodyStart: offset + header,
		end: offset + size,
	};
}

/** 種類が一致する子の箱を並べる。 */
function childBoxes(bytes: Uint8Array, parent: Mp4Box, type: string): Mp4Box[] {
	const found: Mp4Box[] = [];
	let at = parent.bodyStart;
	while (at < parent.end) {
		const box = readBox(bytes, at, parent.end);
		if (box === undefined) break;
		if (box.type === type) found.push(box);
		at = box.end;
	}
	return found;
}

/** MP4 の先頭に来る箱。これ以外で始まるものは MP4 とみなさない。 */
const LEADING_BOXES = new Set(['ftyp', 'moov', 'free', 'skip', 'wide', 'mdat', 'uuid', 'pdin']);

function probeMp4(bytes: Uint8Array): TrackProbeResult {
	let at = 0;

	while (at < bytes.length) {
		const box = readBox(bytes, at, Number.MAX_SAFE_INTEGER);
		// 初期化データを持たない断片（styp / moof 始まり）もここで外れる
		if (box === undefined || !LEADING_BOXES.has(box.type)) return UNKNOWN;

		if (box.type === 'moov') {
			if (box.end <= bytes.length) return readMoov(bytes, box);
			const length = box.end - box.start;
			return length <= MAX_MOOV_BYTES ? { type: 'need-more', offset: box.start, length } : UNKNOWN;
		}
		at = box.end;
	}

	// 本体（mdat）が索引より前にある構成。読み飛ばした先から取り直す
	return at > 0 && Number.isSafeInteger(at) && at !== Number.MAX_SAFE_INTEGER
		? { type: 'need-more', offset: at, length: NEXT_BOX_BYTES }
		: UNKNOWN;
}

function readMoov(bytes: Uint8Array, moov: Mp4Box): TrackProbeResult {
	const handlers = childBoxes(bytes, moov, 'trak')
		.flatMap((trak) => childBoxes(bytes, trak, 'mdia'))
		.flatMap((mdia) => childBoxes(bytes, mdia, 'hdlr'))
		// version/flags(4) + pre_defined(4) の後ろに種類が入る
		.map((hdlr) => fourCc(bytes, hdlr.bodyStart + 8));

	return toResult(handlers.includes('vide'), handlers.includes('soun'));
}

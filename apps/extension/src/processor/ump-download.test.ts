import { describe, expect, it } from 'vitest';
import {
	formatInitializationPart as formatInitialization,
	mediaPart as media,
	mediaHeaderPart as mediaHeader,
	umpPart as part,
	umpResponse as response,
	sabrRedirectPart,
} from '../../test/ump-fixtures';
import { UMP_PART } from '../media/ump/parts';
import {
	decodeProtoFields,
	encodeProtoFields,
	findBytes,
	findNumber,
	stringField,
} from '../media/ump/protobuf';
import { createUmpSession } from './ump-download';

/**
 * UMP は「持っている範囲を申告して続きをもらう」対話。壊れると
 * **途中までのファイルを完成として保存する**か、同じ要求を投げ続ける。
 * ここではその 2 つが起きないことを中心に確かめる。
 */

const URL = 'https://rr1---sn-x.googlevideo.com/videoplayback?sabr=1';
const OTHER_URL = 'https://rr2---sn-y.googlevideo.com/videoplayback?sabr=1';

/** 雛形。意味を知らないフィールドが入っている想定にする。 */
const TEMPLATE = encodeProtoFields([stringField(5, 'ustreamer-config')]);

function session(maxBytes = 1_000_000) {
	return createUmpSession({ url: URL, template: TEMPLATE, maxBytes });
}

/** 組み立てられた本文から、申告した取得済み範囲を読み出す。 */
function bufferedRanges(body: Uint8Array<ArrayBuffer>) {
	const decoded = decodeProtoFields(body);
	if (!decoded.ok) return [];

	return decoded.value
		.filter((field) => field.number === 3 && field.wire === 'bytes')
		.flatMap((field) => {
			const inner = decodeProtoFields(field.wire === 'bytes' ? field.value : new Uint8Array());
			if (!inner.ok) return [];

			const formatId = findBytes(inner.value, 1);
			const format = formatId === undefined ? undefined : decodeProtoFields(formatId);

			return [
				{
					itag: format?.ok === true ? findNumber(format.value, 1) : undefined,
					durationMs: findNumber(inner.value, 3),
					endSegmentIndex: findNumber(inner.value, 5),
				},
			];
		});
}

describe('nextRequest', () => {
	it('最初は取得済みの範囲を申告しない（先頭から取り直す）', () => {
		const request = session().nextRequest();
		expect(request.ok).toBe(true);
		if (!request.ok) return;

		expect(bufferedRanges(request.value.body)).toEqual([]);
		expect(request.value.url).toContain('rn=1');
	});

	it('受け取ったぶんを次の要求で申告する', () => {
		const target = session();
		target.nextRequest();
		target.handleResponse(
			response(
				mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1, startMs: 0, durationMs: 4_000 }),
				media(1, [1, 2, 3]),
			),
		);

		const request = target.nextRequest();
		expect(request.ok).toBe(true);
		if (!request.ok) return;

		expect(bufferedRanges(request.value.body)).toEqual([
			{ itag: 137, durationMs: 4_000, endSegmentIndex: 1 },
		]);
		// 連番を進める（同じ要求として扱われないため）
		expect(request.value.url).toContain('rn=2');
	});

	it('読めない雛形では組み立てない', () => {
		const target = createUmpSession({
			url: URL,
			template: new Uint8Array([0x0b]),
			maxBytes: 1_000,
		});
		expect(target.nextRequest().ok).toBe(false);
	});
});

describe('handleResponse', () => {
	it('系統ごとに書き出す内容を分ける', () => {
		const target = session();
		const outcome = target.handleResponse(
			response(
				mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1 }),
				media(1, [1, 2]),
				mediaHeader({ headerId: 2, itag: 140, sequenceNumber: 1 }),
				media(2, [3, 4, 5]),
			),
		);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;

		const keys = outcome.value.writes.map((write) => write.formatKey);
		expect(new Set(keys).size).toBe(2);
		expect([...(outcome.value.writes[0]?.bytes ?? [])]).toEqual([1, 2]);
		expect(target.receivedBytes()).toBe(5);
	});

	it('同じセグメントが再び届いても二度書かない', () => {
		const target = session();
		const first = mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1 });

		target.handleResponse(response(first, media(1, [1, 2])));
		const again = target.handleResponse(response(first, media(1, [1, 2])));

		expect(again.ok && again.value.writes).toEqual([]);
		expect(target.receivedBytes()).toBe(2);
	});

	it('初期化セグメントは 1 度だけ書く', () => {
		const target = session();
		const init = mediaHeader({ headerId: 1, itag: 137, isInitSegment: true });

		target.handleResponse(response(init, media(1, [9])));
		const again = target.handleResponse(response(init, media(1, [9])));

		expect(again.ok && again.value.writes).toEqual([]);
	});

	it('1 セグメントが複数の MEDIA に分かれていても繋げる', () => {
		const target = session();
		const outcome = target.handleResponse(
			response(
				mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1 }),
				media(1, [1]),
				media(1, [2]),
			),
		);

		expect(outcome.ok && outcome.value.writes.length).toBe(2);
		expect(target.receivedBytes()).toBe(2);
	});

	it('最後のセグメントまで受け取ったら完了にする', () => {
		const target = session();
		const outcome = target.handleResponse(
			response(
				formatInitialization({ itag: 137, endSegmentNumber: 2, mimeType: 'video/mp4' }),
				mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1 }),
				media(1, [1]),
				mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 2 }),
				media(1, [2]),
			),
		);

		expect(outcome.ok && outcome.value.complete).toBe(true);
		expect(target.formats()[0]?.kind).toBe('video');
	});

	it('セグメント番号が分からない配信は再生位置で完了を判断する', () => {
		const target = session();
		const outcome = target.handleResponse(
			response(
				formatInitialization({ itag: 137, durationMs: 4_000 }),
				mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1, startMs: 0, durationMs: 4_000 }),
				media(1, [1]),
			),
		);

		expect(outcome.ok && outcome.value.complete).toBe(true);
		expect(target.progress()).toEqual({ completed: 4_000, total: 4_000 });
	});

	it('片方の系統だけ終わっても完了にしない', () => {
		const target = session();
		const outcome = target.handleResponse(
			response(
				formatInitialization({ itag: 137, endSegmentNumber: 1 }),
				formatInitialization({ itag: 140, endSegmentNumber: 2 }),
				mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1 }),
				media(1, [1]),
				mediaHeader({ headerId: 2, itag: 140, sequenceNumber: 1 }),
				media(2, [2]),
			),
		);

		expect(outcome.ok && outcome.value.complete).toBe(false);
	});

	it('終わりが分からないまま何も返らなくなったら中止する', () => {
		const target = session();
		target.handleResponse(
			response(mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1 }), media(1, [1])),
		);

		expect(target.handleResponse(response()).ok).toBe(true);
		expect(target.handleResponse(response())).toEqual({
			ok: false,
			error: { type: 'incomplete' },
		});
	});

	it('転送指示に従って次の宛先を変える', () => {
		const target = session();
		const outcome = target.handleResponse(response(sabrRedirectPart(OTHER_URL)));
		expect(outcome.ok).toBe(true);

		const request = target.nextRequest();
		expect(request.ok && request.value.url).toContain('rr2---sn-y.googlevideo.com');
	});

	it('転送指示だけの応答は「進んでいない」に数えない', () => {
		const target = session();
		const redirect = response(sabrRedirectPart(OTHER_URL));

		target.handleResponse(redirect);
		target.handleResponse(redirect);

		expect(target.handleResponse(redirect).ok).toBe(true);
	});

	it('配信元以外への転送は拒む', () => {
		const target = session();
		const evil = 'https://evil.example.com/videoplayback';
		expect(target.handleResponse(response(sabrRedirectPart(evil)))).toEqual({
			ok: false,
			error: { type: 'blocked-redirect' },
		});
	});

	it('配信側のエラーをそのまま失敗にする', () => {
		expect(session().handleResponse(response(part(UMP_PART.sabrError, [1])))).toEqual({
			ok: false,
			error: { type: 'sabr-error' },
		});
	});

	it('圧縮されたセグメントは連結しない', () => {
		expect(
			session().handleResponse(
				response(mediaHeader({ headerId: 1, itag: 137, compressionAlgorithm: 1 })),
			),
		).toEqual({ ok: false, error: { type: 'compressed' } });
	});

	it('上限を超えたら止める', () => {
		const target = session(3);
		expect(
			target.handleResponse(
				response(
					mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1 }),
					media(1, [1, 2, 3, 4]),
				),
			),
		).toEqual({ ok: false, error: { type: 'too-large', limitBytes: 3 } });
	});

	it('UMP として読めない応答は失敗にする', () => {
		expect(session().handleResponse(new Uint8Array([0x14, 0x7f]))).toEqual({
			ok: false,
			error: { type: 'invalid-response' },
		});
	});

	it('壊れた MEDIA_HEADER は失敗にする', () => {
		expect(session().handleResponse(response(part(UMP_PART.mediaHeader, [0x0b])))).toEqual({
			ok: false,
			error: { type: 'invalid-response' },
		});
	});

	it('系統が多すぎる配信は扱わない', () => {
		const target = session();
		const parts = [133, 134, 135, 136, 137].map((itag, index) =>
			mediaHeader({ headerId: index + 1, itag, sequenceNumber: 1 }),
		);

		expect(target.handleResponse(response(...parts))).toEqual({
			ok: false,
			error: { type: 'too-many-formats' },
		});
	});

	it('知らない種別のパートは読み飛ばす', () => {
		const outcome = session().handleResponse(
			response(
				part(9_999, [1, 2, 3]),
				mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1 }),
				media(1, [1]),
			),
		);
		expect(outcome.ok && outcome.value.writes.length).toBe(1);
	});

	it('総量が分からないうちは進捗の分母を 0 にする', () => {
		const target = session();
		target.handleResponse(
			response(mediaHeader({ headerId: 1, itag: 137, sequenceNumber: 1 }), media(1, [1])),
		);
		expect(target.progress()).toEqual({ completed: 0, total: 0 });
	});
});

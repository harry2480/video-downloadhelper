import { describe, expect, it } from 'vitest';
import {
	parseAssemblyCommand,
	parseContentMessage,
	parseOffscreenMessage,
	parsePopupMessage,
} from './messages';

/**
 * Content Script はページと同じプロセスで動くため、送られてくる値は
 * 改ざんされ得る。ここは信用境界であり、異常系こそが本体。
 */

function message(candidates: unknown[]): unknown {
	return { kind: 'media-elements-detected', candidates };
}

/**
 * `<video>` 検出のメッセージとして読めたものだけを返す。
 *
 * 判別可能ユニオンなので、種別を確かめてからでないと候補を触れない。
 */
function parseElements(raw: unknown) {
	const parsed = parseContentMessage(raw);
	return parsed?.kind === 'media-elements-detected' ? parsed : undefined;
}

const VALID = {
	sourceUrl: 'https://cdn.example.com/v.mp4',
	detectedBy: 'video-element',
};

describe('parseContentMessage', () => {
	it('正しいメッセージを通す', () => {
		expect(parseElements(message([VALID]))).toEqual({
			kind: 'media-elements-detected',
			candidates: [VALID],
		});
	});

	it('任意項目を引き継ぐ', () => {
		const parsed = parseElements(
			message([{ ...VALID, duration: 120, width: 1920, height: 1080, title: 'タイトル' }]),
		);

		expect(parsed?.candidates[0]).toEqual({
			...VALID,
			duration: 120,
			width: 1920,
			height: 1080,
			title: 'タイトル',
		});
	});

	describe('メッセージ全体の検証', () => {
		it.each([undefined, null, 0, 'text', [], true])('%s を破棄する', (raw) => {
			expect(parseElements(raw)).toBeUndefined();
		});

		it('kind が違うものを破棄する', () => {
			expect(parseElements({ kind: 'other', candidates: [VALID] })).toBeUndefined();
		});

		it('candidates が配列でないものを破棄する', () => {
			expect(parseElements({ kind: 'media-elements-detected', candidates: {} })).toBeUndefined();
		});

		it('有効な候補が 1 件もなければ破棄する', () => {
			expect(parseElements(message([]))).toBeUndefined();
			expect(parseElements(message([{ sourceUrl: 123 }]))).toBeUndefined();
		});
	});

	describe('候補ごとの検証', () => {
		it('不正な候補だけを落として残りを通す', () => {
			const parsed = parseElements(
				message([{ sourceUrl: 123 }, VALID, null, { detectedBy: 'video-element' }]),
			);

			expect(parsed?.candidates).toEqual([VALID]);
		});

		it('detectedBy を列挙値に限定する', () => {
			expect(parseElements(message([{ ...VALID, detectedBy: 'network' }]))).toBeUndefined();
			expect(parseElements(message([{ ...VALID, detectedBy: '__proto__' }]))).toBeUndefined();
		});

		it('空の sourceUrl を破棄する', () => {
			expect(parseElements(message([{ ...VALID, sourceUrl: '' }]))).toBeUndefined();
		});

		it('長すぎる sourceUrl を破棄する', () => {
			const parsed = parseElements(
				message([{ ...VALID, sourceUrl: `https://a.example.com/${'x'.repeat(5_000)}` }]),
			);
			expect(parsed).toBeUndefined();
		});

		it('数値でない duration / width / height を落とす', () => {
			const parsed = parseElements(
				message([{ ...VALID, duration: '120', width: null, height: {} }]),
			);

			expect(parsed?.candidates[0]).toEqual(VALID);
		});

		it('NaN / Infinity / 0 以下を落とす', () => {
			const parsed = parseElements(
				message([{ ...VALID, duration: Number.NaN, width: Number.POSITIVE_INFINITY, height: -1 }]),
			);

			expect(parsed?.candidates[0]).toEqual(VALID);
		});

		it('文字列でない title を落とす', () => {
			const parsed = parseElements(message([{ ...VALID, title: { toString: 'evil' } }]));

			expect(parsed?.candidates[0]).toEqual(VALID);
		});

		it('長すぎる title を切り詰める', () => {
			const parsed = parseElements(message([{ ...VALID, title: 'あ'.repeat(1_000) }]));

			expect(parsed?.candidates[0]?.title).toHaveLength(200);
		});

		it('想定外のキーを取り込まない', () => {
			const parsed = parseElements(message([{ ...VALID, tabId: 999, detectedAt: 1, evil: 'x' }]));

			expect(parsed?.candidates[0]).toEqual(VALID);
		});
	});

	describe('件数の上限', () => {
		it('有効な候補を 500 件までに絞る', () => {
			const many = Array.from({ length: 5_000 }, (_, index) => ({
				...VALID,
				sourceUrl: `https://cdn.example.com/${index}.mp4`,
			}));

			expect(parseElements(message(many))?.candidates).toHaveLength(500);
		});

		it('無効な候補が先頭に並んでも有効な候補を押し出さない', () => {
			// 「先頭 N 件を取ってから絞る」実装だと 0 件になる
			const padded = [
				...Array.from({ length: 100 }, () => ({ sourceUrl: 123 })),
				{ ...VALID, sourceUrl: 'https://cdn.example.com/real.mp4' },
			];

			const parsed = parseElements(message(padded));

			expect(parsed?.candidates).toEqual([
				{ ...VALID, sourceUrl: 'https://cdn.example.com/real.mp4' },
			]);
		});

		it('巨大な配列でも走査を打ち切る', () => {
			const huge = Array.from({ length: 100_000 }, () => ({ sourceUrl: 123 }));

			expect(parseElements(message(huge))).toBeUndefined();
		});
	});
});

describe('parsePopupMessage', () => {
	it('再スキャン要求を通す', () => {
		expect(parsePopupMessage({ kind: 'rescan' })).toEqual({ kind: 'rescan' });
	});

	it('ダウンロード要求を通す', () => {
		expect(
			parsePopupMessage({ kind: 'start-download', request: { mediaId: '1:https://a/v.mp4' } }),
		).toEqual({ kind: 'start-download', request: { mediaId: '1:https://a/v.mp4' } });
	});

	it('選択された品質を引き継ぐ', () => {
		const parsed = parsePopupMessage({
			kind: 'start-download',
			request: { mediaId: '1:https://a/v.m3u8', variantKey: 'k1', audioVariantKey: 'a0' },
		});

		expect(parsed).toEqual({
			kind: 'start-download',
			request: { mediaId: '1:https://a/v.m3u8', variantKey: 'k1', audioVariantKey: 'a0' },
		});
	});

	it('品質の指定が壊れていたら要求ごと捨てる', () => {
		// **既定へ落とさない。** 未指定として扱うと「既定の対象で保存する」
		// ことになり、HLS では Master Playlist をそのまま保存してしまう
		expect(
			parsePopupMessage({
				kind: 'start-download',
				request: { mediaId: '1:https://a/v.mp4', variantKey: 42 },
			}),
		).toBeUndefined();

		expect(
			parsePopupMessage({
				kind: 'start-download',
				request: { mediaId: '1:https://a/v.mp4', variantKey: '' },
			}),
		).toBeUndefined();

		expect(
			parsePopupMessage({
				kind: 'start-download',
				request: { mediaId: '1:https://a/v.mp4', audioVariantKey: 'x'.repeat(4_097) },
			}),
		).toBeUndefined();
	});

	it('中止・再試行の要求を通す', () => {
		expect(parsePopupMessage({ kind: 'cancel-download', taskId: 't1' })).toEqual({
			kind: 'cancel-download',
			taskId: 't1',
		});
		expect(parsePopupMessage({ kind: 'retry-download', taskId: 't1' })).toEqual({
			kind: 'retry-download',
			taskId: 't1',
		});
	});

	it('形が合わないものは破棄する', () => {
		expect(parsePopupMessage(undefined)).toBeUndefined();
		expect(parsePopupMessage('rescan')).toBeUndefined();
		expect(parsePopupMessage([{ kind: 'rescan' }])).toBeUndefined();
		expect(parsePopupMessage({ kind: 'unknown' })).toBeUndefined();
		expect(parsePopupMessage({ kind: 'start-download' })).toBeUndefined();
		expect(parsePopupMessage({ kind: 'start-download', request: { mediaId: '' } })).toBeUndefined();
		expect(parsePopupMessage({ kind: 'start-download', request: { mediaId: 1 } })).toBeUndefined();
		expect(parsePopupMessage({ kind: 'cancel-download' })).toBeUndefined();
		expect(parsePopupMessage({ kind: 'retry-download', taskId: 7 })).toBeUndefined();
	});

	it('長すぎる ID を弾く', () => {
		const long = 'x'.repeat(4_097);

		expect(parsePopupMessage({ kind: 'cancel-download', taskId: long })).toBeUndefined();
		expect(
			parsePopupMessage({ kind: 'start-download', request: { mediaId: long } }),
		).toBeUndefined();
	});
});

describe('parseOffscreenMessage', () => {
	it('進捗を通す', () => {
		expect(
			parseOffscreenMessage({
				kind: 'assembly-progress',
				taskId: 't1',
				completed: 3,
				total: 10,
				bytes: 300,
			}),
		).toEqual({ kind: 'assembly-progress', taskId: 't1', completed: 3, total: 10, bytes: 300 });
	});

	it('完了とオブジェクト URL を通す', () => {
		expect(
			parseOffscreenMessage({
				kind: 'assembly-done',
				taskId: 't1',
				objectUrl: 'blob:chrome-extension://x/abc',
				bytes: 10,
				container: 'mp4',
			}),
		).toEqual({
			kind: 'assembly-done',
			taskId: 't1',
			objectUrl: 'blob:chrome-extension://x/abc',
			bytes: 10,
			container: 'mp4',
		});
	});

	it('知らないコンテナは通さない', () => {
		// 保存名の拡張子に使う。知らない値を通すとファイル名が壊れる
		expect(
			parseOffscreenMessage({
				kind: 'assembly-done',
				taskId: 't1',
				objectUrl: 'blob:chrome-extension://x/abc',
				bytes: 10,
				container: 'mkv',
			}),
		).toBeUndefined();

		expect(
			parseOffscreenMessage({
				kind: 'assembly-done',
				taskId: 't1',
				objectUrl: 'blob:chrome-extension://x/abc',
				bytes: 10,
			}),
		).toBeUndefined();
	});

	it('失敗の理由を通す', () => {
		expect(
			parseOffscreenMessage({ kind: 'assembly-failed', taskId: 't1', reason: '取得できません' }),
		).toEqual({ kind: 'assembly-failed', taskId: 't1', reason: '取得できません' });
	});

	it('形が合わないものは破棄する', () => {
		expect(parseOffscreenMessage(undefined)).toBeUndefined();
		expect(parseOffscreenMessage({ kind: 'assembly-progress' })).toBeUndefined();
		expect(parseOffscreenMessage({ kind: 'unknown', taskId: 't1' })).toBeUndefined();
		expect(
			parseOffscreenMessage({ kind: 'assembly-progress', taskId: 't1', completed: 1, total: 2 }),
		).toBeUndefined();
		expect(
			parseOffscreenMessage({
				kind: 'assembly-progress',
				taskId: 't1',
				completed: -1,
				total: 2,
				bytes: 1,
			}),
		).toBeUndefined();
		expect(
			parseOffscreenMessage({
				kind: 'assembly-progress',
				taskId: 't1',
				completed: Number.NaN,
				total: 2,
				bytes: 1,
			}),
		).toBeUndefined();
		expect(
			parseOffscreenMessage({ kind: 'assembly-done', taskId: 't1', bytes: 1 }),
		).toBeUndefined();
		expect(
			parseOffscreenMessage({ kind: 'assembly-done', taskId: 't1', objectUrl: 'blob:x' }),
		).toBeUndefined();
		expect(parseOffscreenMessage({ kind: 'assembly-failed', taskId: 't1' })).toBeUndefined();
	});
});

describe('parseAssemblyCommand', () => {
	it('組み立ての依頼を通す', () => {
		expect(
			parseAssemblyCommand({
				kind: 'assemble',
				taskId: 't1',
				manifestUrl: 'https://cdn.example.com/index.m3u8',
				format: 'hls',
				maxBytes: 100,
			}),
		).toEqual({
			kind: 'assemble',
			taskId: 't1',
			manifestUrl: 'https://cdn.example.com/index.m3u8',
			format: 'hls',
			maxBytes: 100,
			allowPrivateHosts: false,
		});
	});

	it('DASH の依頼と Representation の指定を通す', () => {
		expect(
			parseAssemblyCommand({
				kind: 'assemble',
				taskId: 't1',
				manifestUrl: 'https://cdn.example.com/manifest.mpd',
				format: 'dash',
				representationId: 'hi',
				maxBytes: 100,
			}),
		).toEqual({
			kind: 'assemble',
			taskId: 't1',
			manifestUrl: 'https://cdn.example.com/manifest.mpd',
			format: 'dash',
			representationId: 'hi',
			maxBytes: 100,
			allowPrivateHosts: false,
		});
	});

	it('知らない形式は受け付けない', () => {
		expect(
			parseAssemblyCommand({
				kind: 'assemble',
				taskId: 't1',
				manifestUrl: 'https://cdn.example.com/x',
				format: 'smooth',
				maxBytes: 100,
			}),
		).toBeUndefined();
	});

	it('Representation の指定が壊れていれば要求ごと捨てる', () => {
		// 未指定として扱うと、既定の Representation で保存してしまう
		for (const representationId of [42, '', 'x'.repeat(4_097)]) {
			expect(
				parseAssemblyCommand({
					kind: 'assemble',
					taskId: 't1',
					manifestUrl: 'https://cdn.example.com/manifest.mpd',
					format: 'dash',
					representationId,
					maxBytes: 100,
				}),
			).toBeUndefined();
		}
	});

	it('中止と解放を通す', () => {
		expect(parseAssemblyCommand({ kind: 'cancel-assembly', taskId: 't1' })).toEqual({
			kind: 'cancel-assembly',
			taskId: 't1',
		});
		expect(parseAssemblyCommand({ kind: 'release-object-url', objectUrl: 'blob:x' })).toEqual({
			kind: 'release-object-url',
			objectUrl: 'blob:x',
		});
	});

	it('プライベート宛の許可を明示されたときだけ真にする', () => {
		const parsed = parseAssemblyCommand({
			kind: 'assemble',
			taskId: 't1',
			manifestUrl: 'https://cdn.example.com/index.m3u8',
			format: 'hls',
			maxBytes: 100,
			allowPrivateHosts: true,
		});

		expect(parsed).toMatchObject({ allowPrivateHosts: true });
	});

	it('HLS の分離音声マニフェスト URL を通す', () => {
		expect(
			parseAssemblyCommand({
				kind: 'assemble',
				taskId: 't1',
				manifestUrl: 'https://cdn.example.com/video.m3u8',
				format: 'hls',
				audioManifestUrl: 'https://cdn.example.com/audio.m3u8',
				maxBytes: 100,
			}),
		).toMatchObject({ audioManifestUrl: 'https://cdn.example.com/audio.m3u8' });
	});

	it('組み立て結果はオブジェクト URL に限る', () => {
		// そのまま chrome.downloads へ渡すため、信頼境界で形を確かめる
		expect(
			parseOffscreenMessage({
				kind: 'assembly-done',
				taskId: 't1',
				objectUrl: 'https://evil.example.com/x',
				bytes: 1,
			}),
		).toBeUndefined();
	});

	it('取得できないスキームのプレイリストは受け付けない', () => {
		expect(
			parseAssemblyCommand({
				kind: 'assemble',
				taskId: 't1',
				manifestUrl: 'file:///etc/passwd',
				format: 'hls',
				maxBytes: 100,
			}),
		).toBeUndefined();
	});

	it('形が合わないものは破棄する', () => {
		expect(parseAssemblyCommand(undefined)).toBeUndefined();
		expect(parseAssemblyCommand({ kind: 'assemble', taskId: 't1' })).toBeUndefined();
		expect(
			parseAssemblyCommand({ kind: 'assemble', taskId: 't1', manifestUrl: 'https://a' }),
		).toBeUndefined();
		expect(parseAssemblyCommand({ kind: 'cancel-assembly' })).toBeUndefined();
		expect(parseAssemblyCommand({ kind: 'release-object-url' })).toBeUndefined();
		expect(parseAssemblyCommand({ kind: 'unknown' })).toBeUndefined();
	});
});

describe('parseContentMessage（配信リクエストの雛形）', () => {
	const VALID_CAPTURE = {
		kind: 'sabr-request-captured',
		url: 'https://rr1---sn-x.googlevideo.com/videoplayback?sabr=1',
		body: 'AAAA',
	};

	it('正しい形を通す', () => {
		expect(parseContentMessage(VALID_CAPTURE)).toEqual(VALID_CAPTURE);
	});

	it('http(s) 以外の URL を破棄する', () => {
		expect(parseContentMessage({ ...VALID_CAPTURE, url: 'file:///etc/passwd' })).toBeUndefined();
		expect(parseContentMessage({ ...VALID_CAPTURE, url: 'javascript:alert(1)' })).toBeUndefined();
	});

	it('空・長すぎる値を破棄する', () => {
		expect(parseContentMessage({ ...VALID_CAPTURE, url: '' })).toBeUndefined();
		expect(parseContentMessage({ ...VALID_CAPTURE, body: '' })).toBeUndefined();
		expect(
			parseContentMessage({ ...VALID_CAPTURE, url: `https://a.example/${'x'.repeat(9_000)}` }),
		).toBeUndefined();
		expect(parseContentMessage({ ...VALID_CAPTURE, body: 'A'.repeat(300 * 1024) })).toBeUndefined();
	});

	it('形が違うものを破棄する', () => {
		expect(parseContentMessage({ ...VALID_CAPTURE, body: 123 })).toBeUndefined();
		expect(parseContentMessage({ ...VALID_CAPTURE, url: null })).toBeUndefined();
	});
});

describe('parseAssemblyCommand（UMP）', () => {
	const VALID = {
		kind: 'assemble-ump',
		taskId: 'task-1',
		capture: {
			url: 'https://rr1---sn-x.googlevideo.com/videoplayback?sabr=1',
			body: 'AAAA',
			capturedAt: 1_000,
		},
		maxBytes: 1_000,
	};

	it('正しい依頼を通す', () => {
		expect(parseAssemblyCommand(VALID)).toEqual(VALID);
	});

	it('雛形が無い依頼を受け取らない', () => {
		expect(parseAssemblyCommand({ ...VALID, capture: undefined })).toBeUndefined();
		expect(parseAssemblyCommand({ ...VALID, capture: { url: VALID.capture.url } })).toBeUndefined();
	});

	it('取得先が http(s) でない依頼を受け取らない', () => {
		expect(
			parseAssemblyCommand({ ...VALID, capture: { ...VALID.capture, url: 'file:///etc/passwd' } }),
		).toBeUndefined();
	});

	it('上限が数値でない依頼を受け取らない', () => {
		expect(parseAssemblyCommand({ ...VALID, maxBytes: '1000' })).toBeUndefined();
	});
});

import { describe, expect, it } from 'vitest';
import type { DetectedMedia } from '../shared/types';
import { buildFilename, sanitizeFilenameBase } from './filename';

function media(overrides: Partial<DetectedMedia> = {}): DetectedMedia {
	return {
		id: '1:https://cdn.example.com/v.mp4',
		tabId: 1,
		pageUrl: 'https://example.com/watch',
		sourceUrl: 'https://cdn.example.com/v.mp4',
		dedupeKey: 'https://cdn.example.com/v.mp4',
		type: 'direct',
		detectedBy: 'network',
		detectedAt: 1_000,
		...overrides,
	};
}

describe('sanitizeFilenameBase', () => {
	it('通常の文字を保つ', () => {
		expect(sanitizeFilenameBase('サンプル動画 2024')).toBe('サンプル動画 2024');
	});

	it('ハイフンやアンダースコアを潰さない', () => {
		expect(sanitizeFilenameBase('第1話-前編_完全版')).toBe('第1話-前編_完全版');
	});

	it.each(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])(
		'ファイル名に使えない %s を落とす',
		(character) => {
			expect(sanitizeFilenameBase(`a${character}b`)).toBe('a b');
		},
	);

	it('制御文字を落とす', () => {
		expect(sanitizeFilenameBase('a\u0000b\u001fc')).toBe('a b c');
	});

	it('改行やタブを空白として扱いまとめる', () => {
		expect(sanitizeFilenameBase('a\n\n\tb')).toBe('a b');
	});

	it('前後の空白を落とす', () => {
		expect(sanitizeFilenameBase('  タイトル  ')).toBe('タイトル');
	});

	it('末尾のドットを落とす（Windows が黙って落とすため）', () => {
		expect(sanitizeFilenameBase('タイトル...')).toBe('タイトル');
	});

	describe('長さの制限', () => {
		const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;

		it('UTF-8 バイト数で切り詰める', () => {
			// 日本語は 1 文字 3 バイト。文字数で切るとバイト数の上限を超える
			const result = sanitizeFilenameBase('あ'.repeat(500));

			expect(byteLength(result)).toBeLessThanOrEqual(200);
			expect(result.length).toBeGreaterThan(0);
		});

		it('絵文字でもバイト数の上限を超えない', () => {
			// 絵文字は UTF-8 で 4 バイト
			const result = sanitizeFilenameBase('😀'.repeat(300));

			expect(byteLength(result)).toBeLessThanOrEqual(200);
		});

		it('サロゲートペアを分断しない', () => {
			// slice で切ると片割れが残り、不正な文字になる
			const result = sanitizeFilenameBase('😀'.repeat(300));

			expect(result).not.toMatch(/[\uD800-\uDFFF]/u);
			expect([...result].every((character) => character !== '\uFFFD')).toBe(true);
		});

		it('上限以内ならそのまま返す', () => {
			expect(sanitizeFilenameBase('短いタイトル')).toBe('短いタイトル');
		});
	});

	it('切り詰めた末尾が空白やドットで終わらない', () => {
		const input = `${'あ'.repeat(79)}. さらに続く`;
		const result = sanitizeFilenameBase(input);

		expect(result.endsWith('.')).toBe(false);
		expect(result.endsWith(' ')).toBe(false);
	});

	it('記号だけの入力は空になる', () => {
		expect(sanitizeFilenameBase('///')).toBe('');
	});
});

describe('buildFilename', () => {
	it('動画タイトルと解像度から組み立てる', () => {
		expect(buildFilename({ media: media({ title: 'サンプル動画', height: 1080 }) })).toBe(
			'サンプル動画_1080p.mp4',
		);
	});

	it('URL に拡張子がなければ Content-Type から決める', () => {
		const name = (mimeType: string, type: 'direct' | 'audio' = 'direct') =>
			buildFilename({
				media: media({ sourceUrl: 'https://cdn.example.com/get?id=1', mimeType, type }),
			})
				.split('.')
				.pop();

		expect(name('video/webm')).toBe('webm');
		expect(name('video/mp4')).toBe('mp4');
		expect(name('audio/mpeg', 'audio')).toBe('mp3');
		expect(name('application/octet-stream')).toBe('mp4');
	});

	it('解像度が不明なら付けない', () => {
		expect(buildFilename({ media: media({ title: 'サンプル動画' }) })).toBe('サンプル動画.mp4');
	});

	it('動画タイトルがなければページタイトルを使う', () => {
		expect(buildFilename({ media: media({ pageTitle: 'ページの題名' }) })).toBe('ページの題名.mp4');
	});

	it('どちらもなければ URL のファイル名を使う', () => {
		expect(buildFilename({ media: media() })).toBe('v.mp4');
	});

	it('URL のファイル名が使えなければ既定名にする', () => {
		expect(buildFilename({ media: media({ sourceUrl: 'https://cdn.example.com/' }) })).toBe(
			'video.mp4',
		);
	});

	it('URL エンコードされたファイル名を復号する', () => {
		expect(
			buildFilename({
				media: media({ sourceUrl: 'https://cdn.example.com/%E5%8B%95%E7%94%BB.mp4' }),
			}),
		).toBe('動画.mp4');
	});

	it('不正なパーセントエンコーディングでも例外を投げない', () => {
		expect(() =>
			buildFilename({ media: media({ sourceUrl: 'https://cdn.example.com/%E0%A4%A.mp4' }) }),
		).not.toThrow();
	});

	describe('拡張子', () => {
		it('直接メディアは URL の拡張子を使う', () => {
			expect(buildFilename({ media: media({ sourceUrl: 'https://cdn.example.com/a.webm' }) })).toBe(
				'a.webm',
			);
		});

		it('クエリ付きでも拡張子を取り違えない', () => {
			expect(
				buildFilename({ media: media({ sourceUrl: 'https://cdn.example.com/a.webm?token=x' }) }),
			).toBe('a.webm');
		});

		it('URL に拡張子がなければ種別から決める', () => {
			expect(buildFilename({ media: media({ sourceUrl: 'https://cdn.example.com/stream' }) })).toBe(
				'stream.mp4',
			);
		});

		it('音声は m4a にする', () => {
			expect(
				buildFilename({ media: media({ type: 'audio', sourceUrl: 'https://cdn.example.com/a' }) }),
			).toBe('a.m4a');
		});

		it('HLS は URL の .m3u8 ではなく出力形式の .ts にする', () => {
			// Phase 1 は TS セグメントの単純連結
			expect(
				buildFilename({
					media: media({ type: 'hls', title: '動画', sourceUrl: 'https://cdn.example.com/m.m3u8' }),
				}),
			).toBe('動画.ts');
		});

		it('DASH は mp4 にする', () => {
			expect(
				buildFilename({
					media: media({ type: 'dash', title: '動画', sourceUrl: 'https://cdn.example.com/m.mpd' }),
				}),
			).toBe('動画.mp4');
		});

		it('拡張子として不自然に長いものを採用しない', () => {
			expect(
				buildFilename({ media: media({ sourceUrl: 'https://cdn.example.com/a.verylongthing' }) }),
			).toBe('a.mp4');
		});
	});

	describe('選択された品質', () => {
		it('品質の解像度を優先する', () => {
			const result = buildFilename({
				media: media({ type: 'hls', title: '動画', height: 480 }),
				variant: { id: 'v0', url: 'https://cdn.example.com/1080.m3u8', height: 1080 },
			});

			expect(result).toBe('動画_1080p.ts');
		});
	});

	describe('危険な入力', () => {
		it('パス区切りを含むタイトルでディレクトリを作らせない', () => {
			const result = buildFilename({ media: media({ title: '../../etc/passwd' }) });

			expect(result).not.toContain('/');
			expect(result).not.toContain('..');
			// 先頭がドットだと Unix で隠しファイルになる
			expect(result.startsWith('.')).toBe(false);
			expect(result).toBe('etc passwd.mp4');
		});

		it('先頭のドットを落とす', () => {
			expect(buildFilename({ media: media({ title: '.hidden' }) })).toBe('hidden.mp4');
		});

		it('Windows の予約名を避ける', () => {
			// CON.mp4 は Windows で作成できない
			const result = buildFilename({ media: media({ title: 'CON', pageTitle: '代替の題名' }) });

			expect(result).toBe('代替の題名.mp4');
		});

		it.each(['CON.txt', 'AUX.2024', 'NUL.js', 'con.anything'])(
			'拡張子付きの予約名 %s も避ける',
			(title) => {
				// Windows はデバイス名を最初のドットより前で解決するため、
				// CON.txt も CON デバイス扱いになる
				expect(buildFilename({ media: media({ title, pageTitle: '代替の題名' }) })).toBe(
					'代替の題名.mp4',
				);
			},
		);

		it.each(['CONIN$', 'CONOUT$'])('%s を避ける', (title) => {
			expect(buildFilename({ media: media({ title, pageTitle: '代替の題名' }) })).toBe(
				'代替の題名.mp4',
			);
		});

		it('予約名を含むだけの名前は避けない', () => {
			// CONTENT は予約名ではない
			expect(buildFilename({ media: media({ title: 'CONTENT' }) })).toBe('CONTENT.mp4');
		});

		it('予約名しかなければ既定名にする', () => {
			expect(
				buildFilename({ media: media({ title: 'NUL', sourceUrl: 'https://a.example.com/' }) }),
			).toBe('video.mp4');
		});

		it('URL のファイル名が予約名なら既定名にする', () => {
			expect(
				buildFilename({ media: media({ sourceUrl: 'https://cdn.example.com/CON.mp4' }) }),
			).toBe('video.mp4');
		});

		it('URL のファイル名が記号だけなら既定名にする', () => {
			// %3A は「:」。復号すると使えない文字だけになる
			expect(
				buildFilename({ media: media({ sourceUrl: 'https://cdn.example.com/%3A%3A.mp4' }) }),
			).toBe('video.mp4');
		});

		it('URL として壊れていても既定名で組み立てる', () => {
			expect(buildFilename({ media: media({ sourceUrl: 'broken' }) })).toBe('video.mp4');
		});

		it('メディア以外の拡張子は種別から決め直す', () => {
			// Content-Type は video/mp4 でも URL のパスは .exe にできる。
			// 保存ダイアログを出さない以上、実行ファイル名で着地させない
			expect(
				buildFilename({
					media: media({
						title: 'かわいい猫の動画',
						sourceUrl: 'https://cdn.example.com/setup.exe',
					}),
				}),
			).toBe('かわいい猫の動画.mp4');

			expect(
				buildFilename({
					media: media({ title: '動画', sourceUrl: 'https://cdn.example.com/a.html' }),
				}),
			).toBe('動画.mp4');
		});

		it('既知のメディア拡張子は URL から引き継ぐ', () => {
			expect(
				buildFilename({
					media: media({ title: '動画', sourceUrl: 'https://cdn.example.com/a.webm' }),
				}),
			).toBe('動画.webm');
		});

		it('空白だけのタイトルを採用しない', () => {
			expect(buildFilename({ media: media({ title: '   ', pageTitle: '題名' }) })).toBe('題名.mp4');
		});
	});
});

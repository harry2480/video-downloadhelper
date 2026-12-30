import { describe, expect, it } from 'vitest';
import { classifyUmpFormat } from './format-kind';

describe('classifyUmpFormat', () => {
	it('MIME タイプを最優先で使う', () => {
		expect(classifyUmpFormat({ itag: 140, mimeType: 'video/mp4; codecs="avc1.4d401f"' })).toBe(
			'video',
		);
		expect(classifyUmpFormat({ itag: 137, mimeType: 'audio/mp4; codecs="mp4a.40.2"' })).toBe(
			'audio',
		);
	});

	it('映像と音声の両方を含む形式を見分ける', () => {
		// 種別だけで見ると video 扱いになり、音声を別に探してしまう
		expect(
			classifyUmpFormat({ itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"' }),
		).toBe('muxed');
		expect(classifyUmpFormat({ itag: 22 })).toBe('muxed');
	});

	it('codecs から映像・音声を判断する（種別より優先）', () => {
		expect(classifyUmpFormat({ itag: 0, mimeType: 'video/mp4; codecs="mp4a.40.2"' })).toBe('audio');
	});

	it('MIME タイプが無ければ itag で判断する', () => {
		expect(classifyUmpFormat({ itag: 137 })).toBe('video');
		expect(classifyUmpFormat({ itag: 140 })).toBe('audio');
	});

	it('判断できないものは unknown にする（映像側へ寄せない）', () => {
		expect(classifyUmpFormat({ itag: 99_999 })).toBe('unknown');
		expect(classifyUmpFormat({ itag: 99_999, mimeType: 'application/octet-stream' })).toBe(
			'unknown',
		);
	});
});

import { describe, expect, it } from 'vitest';
import { parseContentRangeTotal, parseUrlContentLength } from './request-detector';

describe('request detector size parsing', () => {
	it('Content-Range の全体サイズを優先できる', () => {
		expect(parseContentRangeTotal('bytes 0-1023/123456')).toBe(123456);
	});

	it('不完全な Content-Range は無視する', () => {
		expect(parseContentRangeTotal('bytes 0-1023/*')).toBeUndefined();
		expect(parseContentRangeTotal('not-a-range')).toBeUndefined();
	});

	it('googlevideo の clen を全体サイズとして読める', () => {
		expect(
			parseUrlContentLength(
				'https://r1---sn-abc.googlevideo.com/videoplayback?itag=140&clen=123456',
			),
		).toBe(123456);
	});

	it('googlevideo 以外の clen はサイズ根拠にしない', () => {
		expect(parseUrlContentLength('https://cdn.example.com/video.mp4?clen=123456')).toBeUndefined();
	});

	it('YouTube ホストの clen を全体サイズとして読める', () => {
		expect(parseUrlContentLength('https://www.youtube.com/videoplayback?clen=123456')).toBe(123456);
	});
});

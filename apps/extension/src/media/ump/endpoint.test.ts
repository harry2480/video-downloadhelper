import { describe, expect, it } from 'vitest';
import { isSabrEndpointUrl, withRequestNumber } from './endpoint';

/**
 * 宛先の判定は、ページ由来の URL をそのまま叩かないための関門。
 * 通してはいけないものを通さないことが本体。
 */
describe('isSabrEndpointUrl', () => {
	it('配信元の videoplayback だけを通す', () => {
		expect(isSabrEndpointUrl('https://rr1---sn-abc.googlevideo.com/videoplayback?sabr=1')).toBe(
			true,
		);
	});

	it('http は通さない', () => {
		expect(isSabrEndpointUrl('http://rr1---sn-abc.googlevideo.com/videoplayback')).toBe(false);
	});

	it('別ホストを通さない', () => {
		expect(isSabrEndpointUrl('https://evil.example.com/videoplayback')).toBe(false);
		// 部分一致で騙されない
		expect(isSabrEndpointUrl('https://googlevideo.com.evil.example/videoplayback')).toBe(false);
		expect(isSabrEndpointUrl('https://notgooglevideo.com/videoplayback')).toBe(false);
	});

	it('別のパスを通さない', () => {
		expect(isSabrEndpointUrl('https://rr1.googlevideo.com/api/stats/watchtime')).toBe(false);
	});

	it('URL として読めないものを通さない', () => {
		expect(isSabrEndpointUrl('videoplayback')).toBe(false);
	});
});

describe('withRequestNumber', () => {
	it('連番を差し替える', () => {
		expect(withRequestNumber('https://a.googlevideo.com/videoplayback?rn=1&x=2', 7)).toContain(
			'rn=7',
		);
	});

	it('無ければ足す', () => {
		expect(withRequestNumber('https://a.googlevideo.com/videoplayback', 3)).toContain('rn=3');
	});

	it('読めない URL はそのまま返す', () => {
		expect(withRequestNumber('not a url', 3)).toBe('not a url');
	});
});

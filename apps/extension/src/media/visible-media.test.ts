import { describe, expect, it } from 'vitest';
import type { DetectedMedia, MediaVariant } from '../shared/types';
import { selectVisibleMedia } from './visible-media';

const CDN = 'https://cdn.example.com/hls';

function hls(name: string, overrides: Partial<DetectedMedia> = {}): DetectedMedia {
	const url = `${CDN}/${name}`;
	return {
		id: `1:${url}`,
		tabId: 1,
		pageUrl: 'https://example.com/watch',
		sourceUrl: url,
		dedupeKey: url,
		type: 'hls',
		detectedBy: 'network',
		detectedAt: 1_000,
		...overrides,
	};
}

function variant(name: string, overrides: Partial<MediaVariant> = {}): MediaVariant {
	return { id: name, url: `${CDN}/${name}`, ...overrides };
}

const MASTER = hls('master.m3u8', {
	manifestResolved: true,
	variants: [variant('720.m3u8'), variant('480.m3u8')],
});

describe('selectVisibleMedia', () => {
	it('画質一覧に含まれる子プレイリストを隠す', () => {
		const list = [MASTER, hls('720.m3u8'), hls('480.m3u8', { duration: 2_840 })];

		expect(selectVisibleMedia(list)).toEqual([MASTER]);
	});

	it('子が親より先に検出されていても隠す', () => {
		expect(selectVisibleMedia([hls('720.m3u8'), MASTER])).toEqual([MASTER]);
	});

	it('分離音声のプレイリストも隠す', () => {
		const master = hls('master.m3u8', {
			variants: [variant('720.m3u8', { audioUrl: `${CDN}/audio.m3u8` })],
		});

		expect(selectVisibleMedia([master, hls('audio.m3u8')])).toEqual([master]);
	});

	it('揮発的なクエリだけが違う画質 URL も同じ子とみなす', () => {
		const master = hls('master.m3u8', { variants: [variant('720.m3u8?_=123')] });

		expect(selectVisibleMedia([master, hls('720.m3u8')])).toEqual([master]);
	});

	it('署名が違う URL は別物として残す', () => {
		const master = hls('master.m3u8', { variants: [variant('720.m3u8?token=a')] });
		const other = hls('720.m3u8?token=b');

		expect(selectVisibleMedia([master, other])).toEqual([master, other]);
	});

	it('親の画質一覧にない動画は残す', () => {
		const other = hls('other.m3u8');

		expect(selectVisibleMedia([MASTER, other])).toEqual([MASTER, other]);
	});

	it('親を解析し終えるまでは隠さない', () => {
		const list = [hls('master.m3u8'), hls('720.m3u8')];

		expect(selectVisibleMedia(list)).toEqual(list);
	});

	it('保存の状態を持つ子は残す', () => {
		const child = hls('720.m3u8');

		expect(selectVisibleMedia([MASTER, child], new Set([child.id]))).toEqual([MASTER, child]);
	});

	it('互いを指し合う Master を両方とも消さない', () => {
		const a = hls('a.m3u8', { variants: [variant('b.m3u8')] });
		const b = hls('b.m3u8', { variants: [variant('a.m3u8')] });

		expect(selectVisibleMedia([a, b])).toEqual([a, b]);
	});

	it('HLS 以外は対象にしない', () => {
		const dash = hls('manifest.mpd', { type: 'dash', variants: [variant('video.mp4')] });
		const direct = hls('video.mp4', { type: 'direct' });

		expect(selectVisibleMedia([dash, direct])).toEqual([dash, direct]);
	});

	it('壊れた画質 URL があっても他の子を隠す', () => {
		const master = hls('master.m3u8', {
			variants: [variant('x', { url: 'not a url' }), variant('720.m3u8')],
		});

		expect(selectVisibleMedia([master, hls('720.m3u8')])).toEqual([master]);
	});
});

describe('音声だけのものの並び', () => {
	it('後ろへ回し、それ以外の順は変えない', () => {
		const audio = hls('a.m3u8', { trackKind: 'audio-only' });
		const file = hls('b.m4a', { type: 'audio' });
		const mpd = hls('c.mpd', { type: 'dash', variants: [variant('c', { audioOnly: true })] });
		const video = hls('d.m3u8', { trackKind: 'video-only' });
		const unknown = hls('e.m3u8');

		expect(selectVisibleMedia([audio, file, mpd, video, unknown])).toEqual([
			video,
			unknown,
			audio,
			file,
			mpd,
		]);
	});
});

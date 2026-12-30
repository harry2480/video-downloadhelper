import { describe, expect, it } from 'vitest';
import type { FetchRangeResult, MediaFetcherPort } from '../shared/ports/media-fetcher.port';
import type { DetectedMediaRepository } from '../shared/storage/detected-media.repository';
import type { DetectedMedia } from '../shared/types';
import { MediaRegistry } from './media-registry';
import { TrackProber } from './track-prober';

const TAB_ID = 1;
const CDN = 'https://cdn.example.com';
const AUDIO = new Uint8Array([0xff, 0xf1, 0, 0]);
/** 本体が 1,000 バイト続き、その後ろに索引がある MP4 の先頭 */
const MDAT_FIRST = new Uint8Array([0, 0, 3, 232, 0x6d, 0x64, 0x61, 0x74]);

function media(name: string, overrides: Partial<DetectedMedia> = {}): DetectedMedia {
	const url = `${CDN}/${name}`;
	return {
		id: `1:${url}`,
		tabId: TAB_ID,
		pageUrl: 'https://example.com/watch',
		sourceUrl: url,
		dedupeKey: url,
		type: 'direct',
		detectedBy: 'network',
		detectedAt: 1_000,
		...overrides,
	};
}
const playlist = (name: string, overrides: Partial<DetectedMedia> = {}) =>
	media(name, {
		type: 'hls',
		manifestResolved: true,
		trackSample: { url: `${CDN}/${name}.ts` },
		...overrides,
	});

function createHarness(list: DetectedMedia[]) {
	let stored = list;
	const repository: DetectedMediaRepository = {
		findByTab: async () => stored,
		saveForTab: async (_, next) => {
			stored = [...next];
		},
		clearTab: async () => {
			stored = [];
		},
	};
	const registry = new MediaRegistry(repository, () => undefined);
	const requests: { url: string; offset: number; allowPrivateHosts: boolean }[] = [];
	let respond: (offset: number) => Promise<FetchRangeResult> = async () => ({
		ok: true,
		bytes: AUDIO,
	});
	const fetcher: MediaFetcherPort = {
		fetchText: async () => ({ ok: false, reason: 'network' }),
		fetchRange: async (url, { offset, allowPrivateHosts }) => {
			requests.push({ url, offset, allowPrivateHosts });
			return respond(offset);
		},
	};
	const prober = new TrackProber(fetcher, registry);

	return {
		registry,
		prober,
		requests,
		kinds: () => stored.map((item) => item.trackKind),
		stored: () => stored,
		respondWith(next: typeof respond) {
			respond = next;
		},
		run: () => prober.probePending(TAB_ID, stored, registry.currentGeneration(TAB_ID)),
	};
}

describe('probePending', () => {
	it('Master から辿れない HLS を調べ、調べる位置を外す', async () => {
		const harness = createHarness([
			playlist('a.m3u8', { trackSample: { url: 'https://x.example/a', offset: 9 } }),
		]);
		await harness.run();

		expect(harness.requests).toEqual([
			{ url: 'https://x.example/a', offset: 9, allowPrivateHosts: false },
		]);
		expect(harness.kinds()).toEqual(['audio-only']);
		expect(harness.stored()[0]?.trackSample).toBeUndefined();
	});

	it('画質一覧から辿れる子は調べない', async () => {
		const master = playlist('master.m3u8', {
			trackSample: undefined,
			variants: [{ id: 'v0', url: `${CDN}/child.m3u8` }],
		});
		const harness = createHarness([master, playlist('child.m3u8')]);
		await harness.run();

		expect(harness.requests).toHaveLength(0);
	});

	it('解析待ちの HLS がある間は、子かもしれない HLS を調べない', async () => {
		const pending = media('master.m3u8', { type: 'hls' });
		const harness = createHarness([pending, playlist('child.m3u8')]);
		await harness.run();

		expect(harness.requests).toHaveLength(0);
	});

	it('保存できないものは調べない', async () => {
		const harness = createHarness([
			playlist('live.m3u8', { unsupportedReason: 'ライブ' }),
			playlist('drm.m3u8', { drm: true }),
		]);
		await harness.run();

		expect(harness.requests).toHaveLength(0);
	});

	it('動画ファイルは 2 つ以上あるときだけ調べる', async () => {
		const single = createHarness([media('v.mp4'), media('w.webm', { mimeType: 'video/webm' })]);
		await single.run();
		expect(single.requests).toHaveLength(0);

		const pair = createHarness([media('v.mp4'), media('a.mp4', { mimeType: 'video/mp4' })]);
		await pair.run();
		expect(pair.requests).toHaveLength(2);
	});

	it('索引が後ろにあれば読み進める', async () => {
		const harness = createHarness([playlist('a.m3u8')]);
		harness.respondWith(async (offset) => ({
			ok: true,
			bytes: offset === 0 ? MDAT_FIRST : AUDIO,
		}));
		await harness.run();

		expect(harness.requests.map(({ offset }) => offset)).toEqual([0, 1_000]);
		expect(harness.kinds()).toEqual(['audio-only']);
	});

	it('読み進めても終わらなければ打ち切る', async () => {
		const harness = createHarness([playlist('a.m3u8')]);
		harness.respondWith(async () => ({ ok: true, bytes: MDAT_FIRST }));
		await harness.run();

		expect(harness.requests).toHaveLength(3);
		expect(harness.kinds()).toEqual([undefined]);
	});

	it('取得できない・判断できないものを繰り返し調べない', async () => {
		const harness = createHarness([playlist('a.m3u8'), playlist('b.m3u8')]);
		harness.respondWith(async (offset) =>
			harness.requests.length === 1 && offset === 0
				? { ok: false }
				: { ok: true, bytes: new Uint8Array(4) },
		);
		await harness.run();
		await harness.run();

		expect(harness.requests).toHaveLength(2);
		expect(harness.kinds()).toEqual([undefined, undefined]);
	});

	it('タブあたりの件数を抑え、遷移で回復する', async () => {
		const harness = createHarness(Array.from({ length: 50 }, (_, i) => playlist(`${i}.m3u8`)));
		harness.respondWith(async () => ({ ok: false }));
		await harness.run();
		expect(harness.requests).toHaveLength(40);

		harness.prober.forgetTab(TAB_ID);
		await harness.run();
		expect(harness.requests).toHaveLength(80);
	});

	it('遷移したら残りを調べず、結果も反映しない', async () => {
		const list = [playlist('a.m3u8'), playlist('b.m3u8')];
		const harness = createHarness(list);
		harness.respondWith(async () => {
			await harness.registry.clearTab(TAB_ID);
			return { ok: true, bytes: AUDIO };
		});
		await harness.run();

		expect(harness.requests).toHaveLength(1);
		expect(harness.stored()).toEqual([]);
	});
});

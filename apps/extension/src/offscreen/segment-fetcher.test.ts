import { describe, expect, it } from 'vitest';
import type { RefererSession } from './referer-session';
import { createSegmentFetcher } from './segment-fetcher';

/** fetch を差し替えて、動画ファイルの取得を確かめる。 */

const URL_MP4 = 'https://cdn.example.com/v.mp4';
const PAGE = '<!doctype html><title>403</title>';

function respond(
	body: BodyInit | null,
	options: { url?: string; status?: number; headers?: Record<string, string> } = {},
): Response {
	const response = new Response(body, { status: options.status ?? 200, headers: options.headers });
	Object.defineProperty(response, 'url', { value: options.url ?? URL_MP4 });
	return response;
}

function setup(responses: Response[], referer?: RefererSession) {
	const requests: string[] = [];
	const written: Uint8Array[] = [];
	const progress: [number, number | undefined][] = [];
	const fetcher = createSegmentFetcher({
		...(referer !== undefined && { referer }),
		fetchImpl: async (url) => {
			requests.push(String(url));
			const next = responses.shift();
			if (next === undefined) throw new Error('想定外の取得');
			return next;
		},
	});
	const download = (options: { maxBytes?: number; isCancelled?: () => boolean } = {}) =>
		fetcher.downloadFile(URL_MP4, {
			sink: {
				async write(bytes) {
					written.push(bytes);
				},
			},
			maxBytes: options.maxBytes ?? 10_000,
			onProgress: (bytes, total) => progress.push([bytes, total]),
			isCancelled: options.isCancelled ?? (() => false),
		});
	return { fetcher, download, requests, progress, written: () => Buffer.concat(written) };
}

describe('downloadFile', () => {
	it('届いた順に書き出し、進捗を伝える', async () => {
		const body = new Uint8Array(3_000).map((_, index) => index % 251);
		const harness = setup([respond(body, { headers: { 'content-length': '3000' } })]);

		expect(await harness.download()).toEqual({ ok: true, value: { bytes: 3_000 } });
		expect(harness.written()).toEqual(Buffer.from(body));
		expect(harness.progress.at(-1)).toEqual([3_000, 3_000]);
	});

	it('判定に使う長さに満たない小さなファイルも書き出す', async () => {
		const harness = setup([respond('tiny')]);

		expect(await harness.download()).toMatchObject({ ok: true });
		expect(harness.written().toString()).toBe('tiny');
	});

	it('Web ページが返ったら、何も書き出さずに失敗にする', async () => {
		const harness = setup([respond(PAGE, { headers: { 'content-type': 'video/mp4' } })]);

		expect(await harness.download()).toMatchObject({
			ok: false,
			error: { type: 'fetch-failed', failure: { reason: 'web-page' } },
		});
		expect(harness.written()).toHaveLength(0);
	});

	it('空の応答を成功にしない', async () => {
		expect(await setup([respond(null)]).download()).toMatchObject({ ok: false });
		expect(await setup([respond('')]).download()).toMatchObject({ ok: false });
	});

	it('HTTP エラーの番号を伝える', async () => {
		expect(await setup([respond('no', { status: 403 })]).download()).toMatchObject({
			error: { failure: { reason: 'http-error', status: 403 } },
		});
	});

	it('上限を超えたら打ち切る', async () => {
		const harness = setup([respond(new Uint8Array(3_000))]);

		expect(await harness.download({ maxBytes: 1_000 })).toMatchObject({
			error: { type: 'too-large' },
		});
	});

	it('中止されたら止める', async () => {
		const harness = setup([respond(new Uint8Array(3_000))]);

		expect(await harness.download({ isCancelled: () => true })).toMatchObject({
			error: { type: 'cancelled' },
		});
		expect(harness.written()).toHaveLength(0);
	});

	it('転送先がプライベートなら使わない', async () => {
		const harness = setup([respond('data', { url: 'http://192.168.0.1/v.mp4' })]);

		expect(await harness.download()).toMatchObject({ error: { failure: { reason: 'network' } } });
	});
});

describe('Referer', () => {
	it('Referer の付く形にした URL で取得する', async () => {
		const harness = setup([respond('movie')], {
			prepare: async (url) => `${url}#tag`,
			close: async () => {},
		});

		expect(await harness.download()).toMatchObject({ ok: true });
		expect(harness.requests).toEqual([`${URL_MP4}#tag`]);
	});
});

describe('fetchBytes', () => {
	it('セグメントの代わりに Web ページが返ったら失敗にする', async () => {
		const { fetcher } = setup([respond(PAGE)]);

		expect(await fetcher.fetchBytes(URL_MP4)).toEqual({ ok: false, error: { reason: 'web-page' } });
	});
});

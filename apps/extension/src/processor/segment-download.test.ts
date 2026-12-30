import { describe, expect, it } from 'vitest';
import type { DecryptorPort } from '../shared/ports/decryptor.port';
import type { SegmentFetcherPort, SegmentFetchOptions } from '../shared/ports/segment-fetcher.port';
import type { SegmentSinkPort } from '../shared/ports/segment-sink.port';
import { err, ok } from '../shared/utils';
import type { PlannedSegment } from './download-plan';
import { downloadSegments } from './segment-download';

/**
 * 取得制御は Port の実装を差し替えれば Node.js 上で検証できる。
 *
 * ここで押さえるのは「順序が狂わないこと」「同時接続数を守ること」
 * 「諦めどきを間違えないこと」。連結して 1 本の動画にする以上、
 * 順序の乱れは即座に壊れたファイルになる。
 *
 * **書き出しは sink へ順番どおりに流れる。** 取得した並びを返さないので、
 * 順序の検証は「何がどの順で書かれたか」で行う。
 */

function bytes(size: number, fill: number): Uint8Array<ArrayBuffer> {
	return new Uint8Array(new ArrayBuffer(size)).fill(fill);
}

/**
 * 取得の遅さを URL ごとに変えられる Fake。
 *
 * 同時接続数の検証のため、走行中の本数の最大値を記録する。
 */
function createFetcher(options: { delays?: Record<string, number>; fail?: Set<string> } = {}) {
	const requested: string[] = [];
	const ranges: (SegmentFetchOptions['range'] | undefined)[] = [];
	const limits: (number | undefined)[] = [];
	let running = 0;
	let peak = 0;

	const fetcher: SegmentFetcherPort = {
		async fetchBytes(url, fetchOptions) {
			requested.push(url);
			ranges.push(fetchOptions?.range);
			limits.push(fetchOptions?.maxBytes);
			running += 1;
			peak = Math.max(peak, running);

			const delay = options.delays?.[url] ?? 0;
			if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

			running -= 1;

			if (options.fail?.has(url)) return err({ reason: 'network' as const });

			// 鍵は AES-128 の 16 バイト。短い鍵を返す経路も試せるようにする
			if (url.includes('key') && !url.includes('short')) return ok(bytes(16, 0xa5));

			// URL の末尾の数字で中身を区別できるようにする
			const marker = Number(url.match(/(\d+)/)?.[1] ?? 0);
			return ok(bytes(4, marker));
		},
	};

	return { fetcher, requested, ranges, limits, peak: () => peak };
}

/**
 * 書き出し先の Fake。
 *
 * 書かれた順にそのまま覚える。実装が完了順に書けば、この並びが崩れる。
 */
function createSink(options: { failAt?: number; delayMs?: number } = {}) {
	const written: Uint8Array<ArrayBuffer>[] = [];

	const sink: SegmentSinkPort = {
		async write(part) {
			if (written.length === options.failAt) throw new Error('書き出せません');
			if (options.delayMs !== undefined) {
				await new Promise((resolve) => setTimeout(resolve, options.delayMs));
			}
			written.push(part);
		},
	};

	return { sink, written, markers: () => written.map((part) => part[0]) };
}

const urls = (count: number) =>
	Array.from({ length: count }, (_, index) => `https://cdn.example.com/seg${index}.ts`);

/** 平文のセグメント一覧。既存の検証はこの形で足りる。 */
const plain = (count: number): PlannedSegment[] => urls(count).map((url) => ({ url }));

describe('downloadSegments', () => {
	it('取得したセグメントを元の順に書き出す', async () => {
		// 遅い順に返ってくる状況を作る。完了順に書く実装なら壊れる
		const { fetcher } = createFetcher({
			delays: {
				'https://cdn.example.com/seg0.ts': 30,
				'https://cdn.example.com/seg1.ts': 10,
				'https://cdn.example.com/seg2.ts': 0,
			},
		});
		const { sink, markers } = createSink();

		const result = await downloadSegments({
			segments: plain(3),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 3,
		});

		expect(result).toEqual({ ok: true, value: { bytes: 12 } });
		expect(markers()).toEqual([0, 1, 2]);
	});

	it('同時接続数を超えて取りにいかない', async () => {
		const { fetcher, peak } = createFetcher({
			delays: Object.fromEntries(urls(8).map((url) => [url, 10])),
		});
		const { sink } = createSink();

		await downloadSegments({
			segments: plain(8),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 2,
		});

		expect(peak()).toBeLessThanOrEqual(2);
	});

	it('順番待ちが溜まったら新しく取りにいかない', async () => {
		// 先頭が遅いと、後続だけが完了して書き出せないまま溜まる。
		// 際限なく取りにいくと、逐次書き込みにした意味がなくなる
		const { fetcher, requested } = createFetcher({
			delays: { 'https://cdn.example.com/seg0.ts': 60 },
		});
		const { sink } = createSink();

		const pending = downloadSegments({
			segments: plain(50),
			fetcher,
			sink,
			maxBytes: 100_000,
			concurrency: 2,
		});

		await new Promise((resolve) => setTimeout(resolve, 20));

		// 走行中の 1 本（seg0）と、順番待ちの 4 本（同時接続数の 2 倍）で頭打ち
		expect(requested).toHaveLength(5);

		await pending;
	});

	it('セグメント数が同時接続数より少なくても取得できる', async () => {
		const { fetcher, requested } = createFetcher();
		const { sink } = createSink();

		const result = await downloadSegments({
			segments: plain(2),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 6,
		});

		expect(result.ok).toBe(true);
		expect(requested).toHaveLength(2);
	});

	it('進捗を本数と累計バイト数で伝える', async () => {
		const { fetcher } = createFetcher();
		const { sink } = createSink();
		const progress: { completed: number; bytes: number }[] = [];

		await downloadSegments({
			segments: plain(3),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 1,
			onProgress: (completed, bytes) => progress.push({ completed, bytes }),
		});

		expect(progress).toEqual([
			{ completed: 1, bytes: 4 },
			{ completed: 2, bytes: 8 },
			{ completed: 3, bytes: 12 },
		]);
	});

	it('取得に失敗したら何本目かを添えて返す', async () => {
		const { fetcher } = createFetcher({ fail: new Set(['https://cdn.example.com/seg1.ts']) });
		const { sink } = createSink();

		const result = await downloadSegments({
			segments: plain(3),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 1,
		});

		expect(result).toEqual({
			ok: false,
			error: { type: 'fetch-failed', index: 1, failure: { reason: 'network' } },
		});
	});

	it('書き出しに失敗したら何本目かを添えて返す', async () => {
		// ディスクの空きが尽きた場合。取得は続けず、途中まで書いたものも使わない
		const { fetcher } = createFetcher();
		const { sink } = createSink({ failAt: 1 });

		const result = await downloadSegments({
			segments: plain(5),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 1,
		});

		expect(result).toEqual({ ok: false, error: { type: 'write-failed', index: 1 } });
	});

	it('書き出している最中に取得が失敗したら続きを書き出さない', async () => {
		// 書き出しは 1 本ずつ順番に進む。その間に別のワーカーが失敗したら、
		// 穴の空いたファイルを作らないためにそこで止める
		const { fetcher } = createFetcher({
			fail: new Set(['https://cdn.example.com/seg2.ts']),
			delays: { 'https://cdn.example.com/seg2.ts': 20 },
		});
		const { sink, written } = createSink({ delayMs: 40 });

		const result = await downloadSegments({
			segments: plain(5),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 3,
		});

		expect(result).toEqual({
			ok: false,
			error: { type: 'fetch-failed', index: 2, failure: { reason: 'network' } },
		});
		// 失敗が確定する前に始めた 1 本ぶんで止まる
		expect(written).toHaveLength(1);
	});

	it('失敗したら残りを取りにいかない', async () => {
		// 失敗が分かった後も取り続けると、無駄な通信で配信側に負荷をかける
		const { fetcher, requested } = createFetcher({
			fail: new Set(['https://cdn.example.com/seg0.ts']),
		});
		const { sink } = createSink();

		await downloadSegments({
			segments: plain(10),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 1,
		});

		expect(requested).toHaveLength(1);
	});

	it('並行して走っている取得も失敗が分かった時点で降りる', async () => {
		// 失敗が確定した後も取り続けると、無駄な通信で配信側に負荷をかける
		const { fetcher, requested } = createFetcher({
			fail: new Set(['https://cdn.example.com/seg0.ts']),
			delays: {
				'https://cdn.example.com/seg1.ts': 20,
				'https://cdn.example.com/seg2.ts': 20,
			},
		});
		const { sink } = createSink();

		const result = await downloadSegments({
			segments: plain(9),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 3,
		});

		expect(result.ok).toBe(false);
		// 走り出していた 3 本で止まる
		expect(requested).toHaveLength(3);
	});

	it('合計が上限を超えたら打ち切る', async () => {
		// 結合に ffmpeg を使う経路は全体がメモリに載る。際限なく積ませない
		const { fetcher } = createFetcher();
		const { sink } = createSink();

		const result = await downloadSegments({
			segments: plain(5),
			fetcher,
			sink,
			maxBytes: 7,
			concurrency: 1,
		});

		expect(result).toEqual({ ok: false, error: { type: 'too-large', limitBytes: 7 } });
	});

	it('上限を指定しなければ打ち切らない', async () => {
		// 逐次書き込みできる保存先では、ディスクの空きだけが上限になる
		const { fetcher } = createFetcher();
		const { sink, markers } = createSink();

		const result = await downloadSegments({ segments: plain(5), fetcher, sink, concurrency: 1 });

		expect(result).toEqual({ ok: true, value: { bytes: 20 } });
		expect(markers()).toEqual([0, 1, 2, 3, 4]);
	});

	it('中止されたら取得を止める', async () => {
		const { fetcher, requested } = createFetcher();
		const { sink } = createSink();
		let cancelled = false;

		const result = await downloadSegments({
			segments: plain(10),
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 1,
			onProgress: () => {
				cancelled = true;
			},
			isCancelled: () => cancelled,
		});

		expect(result).toEqual({ ok: false, error: { type: 'cancelled' } });
		expect(requested).toHaveLength(1);
	});

	it('セグメントが 0 本なら何も書き出さない', async () => {
		const { fetcher, requested } = createFetcher();
		const { sink, written } = createSink();

		const result = await downloadSegments({ segments: [], fetcher, sink, maxBytes: 1_000 });

		expect(result).toEqual({ ok: true, value: { bytes: 0 } });
		expect(requested).toHaveLength(0);
		expect(written).toHaveLength(0);
	});
});

describe('バイトレンジ', () => {
	it('範囲を Port へそのまま渡す', async () => {
		// 1 つのファイルを複数セグメントで共有する。範囲を落とすと
		// 同じ内容を繰り返した壊れたファイルになる
		const { fetcher, requested, ranges } = createFetcher();
		const { sink } = createSink();

		await downloadSegments({
			segments: [
				{ url: 'https://cdn.example.com/all.ts', byteRange: { length: 100, offset: 0 } },
				{ url: 'https://cdn.example.com/all.ts', byteRange: { length: 120, offset: 100 } },
			],
			fetcher,
			sink,
			maxBytes: 1_000,
			concurrency: 1,
		});

		expect(requested).toEqual(['https://cdn.example.com/all.ts', 'https://cdn.example.com/all.ts']);
		expect(ranges).toEqual([
			{ offset: 0, length: 100 },
			{ offset: 100, length: 120 },
		]);
	});

	it('1 本ぶんの上限を Port へ渡す', async () => {
		// SegmentBase の DASH は 1 ファイルで全体を成す。セグメント 1 本ぶんの
		// 上限では大きな動画が必ず失敗する
		const { fetcher, limits } = createFetcher();
		const { sink } = createSink();

		await downloadSegments({
			segments: [{ url: 'https://cdn.example.com/whole.mp4', maxBytes: 2_000 }],
			fetcher,
			sink,
			maxBytes: 10_000,
		});

		expect(limits).toEqual([2_000]);
	});

	it('範囲が無ければ渡さない', async () => {
		const { fetcher, ranges } = createFetcher();
		const { sink } = createSink();

		await downloadSegments({ segments: plain(1), fetcher, sink, maxBytes: 1_000 });

		expect(ranges).toEqual([undefined]);
	});
});

describe('AES-128 の復号', () => {
	const KEY_URL = 'https://cdn.example.com/key.bin';
	const iv = () => new Uint8Array(new ArrayBuffer(16));

	function createDecryptor(options: { fail?: boolean } = {}) {
		const calls: { data: number; key: number }[] = [];

		const decryptor: DecryptorPort = {
			async decryptAesCbc(data, key) {
				calls.push({ data: data[0] ?? -1, key: key[0] ?? -1 });
				if (options.fail === true) return err({ reason: 'decrypt-failed' as const });

				// 復号したことが分かるよう中身を変える
				return ok(new Uint8Array(new ArrayBuffer(2)).fill(0xff));
			},
		};

		return { decryptor, calls };
	}

	function encrypted(count: number): PlannedSegment[] {
		return urls(count).map((url) => ({ url, decryption: { keyUrl: KEY_URL, iv: iv() } }));
	}

	it('鍵を取得して復号した結果を書き出す', async () => {
		const { fetcher } = createFetcher();
		const { decryptor, calls } = createDecryptor();
		const { sink, markers } = createSink();

		const result = await downloadSegments({
			segments: encrypted(2),
			fetcher,
			sink,
			decryptor,
			maxBytes: 1_000,
			concurrency: 1,
		});

		expect(result.ok).toBe(true);
		expect(markers()).toEqual([0xff, 0xff]);
		expect(calls).toHaveLength(2);
	});

	it('鍵の取得に 16 バイトの上限を渡す', async () => {
		// 読み切ってから長さを見ると、巨大な応答を返す鍵 URL で
		// メモリを食い潰される
		const { fetcher, requested, limits } = createFetcher();
		const { decryptor } = createDecryptor();
		const { sink } = createSink();

		await downloadSegments({
			segments: encrypted(1),
			fetcher,
			sink,
			decryptor,
			maxBytes: 1_000,
		});

		expect(limits[requested.indexOf(KEY_URL)]).toBe(16);
	});

	it('同じ鍵は 1 回しか取得しない', async () => {
		// セグメント本数ぶん取りに行くと、配信側から見て不自然な量になる
		const { fetcher, requested } = createFetcher();
		const { decryptor } = createDecryptor();
		const { sink } = createSink();

		await downloadSegments({
			segments: encrypted(5),
			fetcher,
			sink,
			decryptor,
			maxBytes: 1_000,
			concurrency: 3,
		});

		expect(requested.filter((url) => url === KEY_URL)).toHaveLength(1);
	});

	it('鍵を取得できなければ失敗にする', async () => {
		const { fetcher } = createFetcher({ fail: new Set([KEY_URL]) });
		const { decryptor } = createDecryptor();
		const { sink } = createSink();

		const result = await downloadSegments({
			segments: encrypted(1),
			fetcher,
			sink,
			decryptor,
			maxBytes: 1_000,
		});

		expect(result).toEqual({
			ok: false,
			error: { type: 'key-failed', index: 0, failure: { reason: 'network' } },
		});
	});

	it('鍵の長さが 16 バイトでなければ復号しない', async () => {
		// AES-128 の鍵として使えない長さ。復号を試みる前に落とす
		const { fetcher } = createFetcher();
		const { decryptor, calls } = createDecryptor();
		const { sink } = createSink();

		const result = await downloadSegments({
			segments: [
				{
					url: urls(1)[0] as string,
					decryption: { keyUrl: 'https://cdn.example.com/short-key.bin', iv: iv() },
				},
			],
			fetcher,
			sink,
			decryptor,
			maxBytes: 1_000,
		});

		expect(result).toEqual({ ok: false, error: { type: 'decrypt-failed', index: 0 } });
		expect(calls).toHaveLength(0);
	});

	it('復号に失敗したら暗号文を書き出さない', async () => {
		const { fetcher } = createFetcher();
		const { decryptor } = createDecryptor({ fail: true });
		const { sink, written } = createSink();

		const result = await downloadSegments({
			segments: [{ url: urls(1)[0] as string, decryption: { keyUrl: KEY_URL, iv: iv() } }],
			fetcher,
			sink,
			decryptor,
			maxBytes: 1_000,
		});

		expect(result).toEqual({ ok: false, error: { type: 'decrypt-failed', index: 0 } });
		expect(written).toHaveLength(0);
	});

	it('復号器が無ければ暗号文を平文として書き出さない', async () => {
		// ここで通してしまうと、再生できないファイルが「保存できた」として残る
		const { fetcher } = createFetcher();
		const { sink, written } = createSink();

		const result = await downloadSegments({
			segments: encrypted(1),
			fetcher,
			sink,
			maxBytes: 1_000,
		});

		expect(result).toEqual({ ok: false, error: { type: 'decrypt-failed', index: 0 } });
		expect(written).toHaveLength(0);
	});
});

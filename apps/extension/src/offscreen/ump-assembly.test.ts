import { describe, expect, it, vi } from 'vitest';
import {
	formatInitializationPart,
	mediaHeaderPart,
	mediaPart,
	umpResponse,
} from '../../test/ump-fixtures';
import { encodeProtoFields, stringField } from '../media/ump/protobuf';
import type { MuxerPort } from '../shared/ports/muxer.port';
import type { SegmentFetchFailure } from '../shared/ports/segment-fetcher.port';
import { err, ok, type Result } from '../shared/utils';
import type { AssemblyFile } from './opfs-store';
import type { OffscreenFetcher } from './segment-fetcher';
import { runUmpAssembly } from './ump-assembly';

/**
 * 取得の配線。**片側だけのファイルを成功として返さない**ことと、
 * 途中で降りたときに書きかけを持ち出さないことを確かめる。
 */

const CAPTURE = {
	url: 'https://rr1---sn-x.googlevideo.com/videoplayback?sabr=1',
	// 雛形（意味を知らないフィールドが 1 つ入っているだけの本文）
	body: btoa(String.fromCharCode(...encodeProtoFields([stringField(5, 'config')]))),
	capturedAt: 1_000,
};

type FakeFile = AssemblyFile & { readonly bytes: number[]; readonly discarded: boolean };

function fakeFile(options: { failWrite?: boolean } = {}): FakeFile {
	const bytes: number[] = [];
	let discarded = false;

	return {
		get bytes() {
			return bytes;
		},
		get discarded() {
			return discarded;
		},
		sink: {
			async write(chunk) {
				if (options.failWrite === true) throw new Error('書き込みに失敗');
				bytes.push(...chunk);
			},
		},
		async close() {
			return { name: 'input', size: bytes.length } as unknown as File;
		},
		async publish() {
			return { objectUrl: 'blob:published', bytes: bytes.length };
		},
		async discard() {
			discarded = true;
		},
	};
}

function fakeFetcher(
	responses: Result<Uint8Array<ArrayBuffer>, SegmentFetchFailure>[],
): OffscreenFetcher & { readonly calls: string[] } {
	const calls: string[] = [];

	return {
		get calls() {
			return calls;
		},
		async postBytes(url) {
			calls.push(url);
			return responses.shift() ?? err({ reason: 'network' });
		},
		async fetchBytes() {
			throw new Error('UMP では使わない');
		},
		async fetchText() {
			throw new Error('UMP では使わない');
		},
	};
}

const muxer: MuxerPort = {
	async mux() {
		return ok(new Uint8Array([9, 9]));
	},
};

function options(
	overrides: {
		responses?: Result<Uint8Array<ArrayBuffer>, SegmentFetchFailure>[];
		files?: FakeFile[];
		capture?: typeof CAPTURE;
		isCancelled?: () => boolean;
		muxer?: MuxerPort;
	} = {},
) {
	const files = overrides.files ?? [fakeFile(), fakeFile(), fakeFile()];
	let opened = 0;
	const progress: { completed: number; total: number; bytes: number }[] = [];

	return {
		files,
		progress,
		params: {
			capture: overrides.capture ?? CAPTURE,
			maxBytes: 1_000_000,
			fetcher: fakeFetcher(overrides.responses ?? []),
			muxer: overrides.muxer ?? muxer,
			openFile: async () => {
				const file = files[opened++];
				if (file === undefined) throw new Error('開きすぎ');
				return file;
			},
			isCancelled: overrides.isCancelled ?? (() => false),
			onProgress: (value: { completed: number; total: number; bytes: number }) => {
				progress.push(value);
			},
		},
	};
}

/** 1 本で完結する配信（映像と音声が同じ系統）。 */
function muxedResponse() {
	return umpResponse(
		formatInitializationPart({
			itag: 18,
			mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
			endSegmentNumber: 1,
			durationMs: 4_000,
		}),
		mediaHeaderPart({ headerId: 1, itag: 18, sequenceNumber: 1, startMs: 0, durationMs: 4_000 }),
		mediaPart(1, [1, 2, 3]),
	);
}

describe('runUmpAssembly', () => {
	it('最後まで取得できたら 1 本のファイルを返す', async () => {
		const setup = options({ responses: [ok(muxedResponse())] });

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(true);
		expect(setup.files[0]?.bytes).toEqual([1, 2, 3]);
		expect(setup.progress.at(-1)).toEqual({ completed: 4_000, total: 4_000, bytes: 3 });
	});

	it('映像と音声が分かれていれば結合する', async () => {
		const mux = vi.fn(async () => ok(new Uint8Array([9, 9])));
		const setup = options({
			muxer: { mux },
			responses: [
				ok(
					umpResponse(
						formatInitializationPart({
							itag: 137,
							mimeType: 'video/mp4; codecs="avc1.640028"',
							endSegmentNumber: 1,
						}),
						formatInitializationPart({
							itag: 140,
							mimeType: 'audio/mp4; codecs="mp4a.40.2"',
							endSegmentNumber: 1,
						}),
						mediaHeaderPart({ headerId: 1, itag: 137, sequenceNumber: 1 }),
						mediaPart(1, [1, 2]),
						mediaHeaderPart({ headerId: 2, itag: 140, sequenceNumber: 1 }),
						mediaPart(2, [3]),
					),
				),
			],
		});

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(true);
		expect(mux).toHaveBeenCalledTimes(1);
		// 結合結果は新しいファイルへ書き出す
		expect(setup.files[2]?.bytes).toEqual([9, 9]);
	});

	it('映像だけしか取れていなければ保存しない', async () => {
		// 音の出ない動画が「成功」として出来上がるのを防ぐ
		const setup = options({
			responses: [
				ok(
					umpResponse(
						formatInitializationPart({
							itag: 137,
							mimeType: 'video/mp4; codecs="avc1.640028"',
							endSegmentNumber: 1,
						}),
						mediaHeaderPart({ headerId: 1, itag: 137, sequenceNumber: 1 }),
						mediaPart(1, [1, 2]),
					),
				),
			],
		});

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.reason).toContain('音声を取得できませんでした');
	});

	it('複数回に分けて取得する', async () => {
		const setup = options({
			responses: [
				ok(
					umpResponse(
						formatInitializationPart({
							itag: 18,
							mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
							endSegmentNumber: 2,
						}),
						mediaHeaderPart({ headerId: 1, itag: 18, sequenceNumber: 1 }),
						mediaPart(1, [1]),
					),
				),
				ok(
					umpResponse(
						mediaHeaderPart({ headerId: 1, itag: 18, sequenceNumber: 2 }),
						mediaPart(1, [2]),
					),
				),
			],
		});

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(true);
		expect(setup.files[0]?.bytes).toEqual([1, 2]);
		expect(setup.params.fetcher.calls).toHaveLength(2);
	});

	it('中止されていれば通信しない', async () => {
		const setup = options({ responses: [ok(muxedResponse())], isCancelled: () => true });

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(false);
		expect(setup.params.fetcher.calls).toHaveLength(0);
	});

	it('期限切れは取り直せることが分かる文言にする', async () => {
		const setup = options({ responses: [err({ reason: 'http-error', status: 403 })] });

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.reason).toContain('再読み込み');
	});

	it('書き出しに失敗したら理由を返す', async () => {
		const setup = options({
			responses: [ok(muxedResponse())],
			files: [fakeFile({ failWrite: true })],
		});

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.reason).toContain('ディスク');
	});

	it('配信元以外の雛形は取得しない', async () => {
		const setup = options({
			capture: { ...CAPTURE, url: 'https://evil.example.com/videoplayback' },
			responses: [ok(muxedResponse())],
		});

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(false);
		expect(setup.params.fetcher.calls).toHaveLength(0);
	});

	it('読めない雛形は取得しない', async () => {
		const setup = options({ capture: { ...CAPTURE, body: '***' } });

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(false);
		expect(setup.params.fetcher.calls).toHaveLength(0);
	});

	it('最後まで取得できなければ失敗にする', async () => {
		// 途中までのファイルを完成として渡さない
		const setup = options({
			responses: [
				ok(
					umpResponse(
						mediaHeaderPart({ headerId: 1, itag: 18, sequenceNumber: 1 }),
						mediaPart(1, [1]),
					),
				),
				ok(umpResponse()),
				ok(umpResponse()),
			],
		});

		const result = await runUmpAssembly(setup.params);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.reason).toContain('確認できなかった');
	});
});

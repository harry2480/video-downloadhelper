import { describe, expect, it } from 'vitest';
import type { DetectionInput } from '../media/detected-media.model';
import { variantKey } from '../media/variant-selection';
import type { AssemblerPort, AssemblyJob, UmpAssemblyJob } from '../shared/ports/assembler.port';
import type {
	DownloaderPort,
	DownloadSnapshot,
	DownloadStartFailure,
} from '../shared/ports/download.port';
import type { DetectedMediaRepository } from '../shared/storage/detected-media.repository';
import type { DownloadTaskRepository } from '../shared/storage/download-task.repository';
import type { SabrCaptureRepository } from '../shared/storage/sabr-capture.repository';
import type { DetectedMedia, DownloadTask, SabrCapture } from '../shared/types';
import { err, ok } from '../shared/utils';
import { DownloadManager } from './download-manager';
import { MediaRegistry } from './media-registry';

/**
 * DownloadManager は chrome.* に触れず、ブラウザの保存機能を Port 経由で受け取る。
 *
 * ここで押さえるのは「保存してよいものだけを保存すること」と
 * 「Service Worker が止まっても状態が storage 側に残ること」。
 */

const TAB_ID = 1;
const MP4_URL = 'https://cdn.example.com/movie.mp4';
const HLS_URL = 'https://cdn.example.com/master.m3u8';
const UMP_URL = 'https://rr1---sn-x.googlevideo.com/videoplayback?sabr=1';

function input(sourceUrl: string, overrides: Partial<DetectionInput> = {}): DetectionInput {
	return {
		tabId: TAB_ID,
		pageUrl: 'https://example.com/watch',
		pageTitle: 'サンプル動画',
		sourceUrl,
		detectedBy: 'network',
		detectedAt: 1_000,
		...overrides,
	};
}

function createHarness() {
	const mediaStore = new Map<number, DetectedMedia[]>();
	const mediaRepository: DetectedMediaRepository = {
		async findByTab(tabId) {
			return mediaStore.get(tabId) ?? [];
		},
		async saveForTab(tabId, media) {
			mediaStore.set(tabId, [...media]);
		},
		async clearTab(tabId) {
			mediaStore.delete(tabId);
		},
	};
	const captures = new Map<number, SabrCapture>();
	const captureRepository: SabrCaptureRepository = {
		async findByTab(tabId) {
			return captures.get(tabId);
		},
		async saveForTab(tabId, capture) {
			captures.set(tabId, capture);
		},
		async clearTab(tabId) {
			captures.delete(tabId);
		},
	};
	const registry = new MediaRegistry(mediaRepository, captureRepository, () => undefined);

	let stored: DownloadTask[] = [];
	const taskRepository: DownloadTaskRepository = {
		async findAll() {
			return [...stored];
		},
		async saveAll(tasks) {
			stored = [...tasks];
		},
	};

	const started: { url: string; filename: string }[] = [];
	const cancelled: number[] = [];
	let snapshots: DownloadSnapshot[] = [];
	let nextDownloadId = 1;
	let startResult: () => ReturnType<DownloaderPort['start']> = async () => ok(nextDownloadId++);

	const downloader: DownloaderPort = {
		async start(request) {
			started.push(request);
			return startResult();
		},
		async cancel(downloadId) {
			cancelled.push(downloadId);
		},
		async query(ids) {
			return snapshots.filter((snapshot) => ids.includes(snapshot.downloadId));
		},
		subscribe() {
			// Service Worker 側で購読する。ここでは使わない
		},
	};

	const jobs: AssemblyJob[] = [];
	const cancelledJobs: string[] = [];
	const released: string[] = [];
	let startAssemblyFails = false;

	const umpJobs: UmpAssemblyJob[] = [];

	const assembler: AssemblerPort = {
		async start(job) {
			if (startAssemblyFails) throw new Error('offscreen を作れない');
			jobs.push(job);
		},
		async startUmp(job) {
			if (startAssemblyFails) throw new Error('offscreen を作れない');
			umpJobs.push(job);
		},
		async cancel(taskId) {
			cancelledJobs.push(taskId);
		},
		async release(objectUrl) {
			released.push(objectUrl);
		},
	};

	const broadcasts: { tabId: number; tasks: DownloadTask[] }[] = [];
	let seq = 0;
	let time = 1_000;
	const manager = new DownloadManager(
		downloader,
		assembler,
		taskRepository,
		registry,
		(tabId, tasks) => broadcasts.push({ tabId, tasks }),
		() => time,
		() => `task-${++seq}`,
	);

	return {
		manager,
		registry,
		started,
		cancelled,
		broadcasts,
		jobs,
		umpJobs,
		captures,
		cancelledJobs,
		released,
		failAssemblyStart() {
			startAssemblyFails = true;
		},
		get tasks() {
			return stored;
		},
		failStart(failure: DownloadStartFailure) {
			startResult = async () => err(failure);
		},
		setSnapshots(next: DownloadSnapshot[]) {
			snapshots = next;
		},
		/** 既存のタスクを直接置く。上限まわりの検証に使う */
		seedTasks(next: DownloadTask[]) {
			stored = [...next];
		},
		advance(ms: number) {
			time += ms;
		},
		/** Service Worker が依頼の途中で止まった状態を作る */
		strandTask() {
			stored = stored.map((task) => ({ ...task, status: 'queued' as const }));
		},
		/** UMP を検出し、取得の雛形も揃った状態にする */
		async detectUmp(options: { withCapture?: boolean } = {}) {
			if (options.withCapture !== false) {
				await registry.attachSabrCapture(
					TAB_ID,
					{ url: UMP_URL, body: 'AAAA', capturedAt: 1_000 },
					registry.currentGeneration(TAB_ID),
				);
			}
			return this.detect(UMP_URL, { contentType: 'application/vnd.yt-ump' });
		},
		async detectHls(sourceUrl: string = HLS_URL) {
			const found = await this.detect(sourceUrl);
			await this.enrich(found.dedupeKey, {});
			return { ...found, manifestResolved: true };
		},
		async detect(sourceUrl: string, overrides: Partial<DetectionInput> = {}) {
			await registry.register(input(sourceUrl, overrides), registry.currentGeneration(TAB_ID));
			const media = await registry.list(TAB_ID);
			const found = media.find((item) => item.sourceUrl === sourceUrl);
			if (found === undefined) throw new Error('検出できていない');
			return found;
		},
		async enrich(dedupeKey: string, analysis: Parameters<MediaRegistry['enrich']>[3]) {
			await registry.enrich(TAB_ID, dedupeKey, registry.currentGeneration(TAB_ID), analysis);
		},
	};
}

describe('start', () => {
	it('直接メディアの保存を開始し、状態を保存する', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.started).toEqual([{ url: MP4_URL, filename: expect.stringMatching(/\.mp4$/) }]);
		expect(harness.tasks[0]).toMatchObject({
			mediaId: media.id,
			tabId: TAB_ID,
			status: 'downloading',
			browserDownloadId: 1,
		});
	});

	it('ページタイトルからファイル名を組み立てる', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.tasks[0]?.filename).toBe('サンプル動画.mp4');
	});

	it('選択された品質の URL を取得する', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.enrich(media.dedupeKey, {
			variants: [
				{ id: 'v0', url: 'https://cdn.example.com/1080.mp4', height: 1080 },
				{ id: 'v1', url: 'https://cdn.example.com/720.mp4', height: 720 },
			],
		});

		await harness.manager.start(TAB_ID, {
			mediaId: media.id,
			variantKey: variantKey({ id: 'v1', url: 'https://cdn.example.com/720.mp4', height: 720 }),
		});

		expect(harness.started[0]?.url).toBe('https://cdn.example.com/720.mp4');
		expect(harness.tasks[0]?.filename).toBe('サンプル動画_720p.mp4');
	});

	it('品質 URL のスキームが不正なら取得しない', async () => {
		// マニフェスト由来の URL は検出時の関門を通っていない
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.enrich(media.dedupeKey, {
			variants: [{ id: 'v0', url: 'file:///etc/passwd', height: 1080 }],
		});

		await harness.manager.start(TAB_ID, {
			mediaId: media.id,
			variantKey: variantKey({ id: 'v0', url: 'file:///etc/passwd', height: 1080 }),
		});

		expect(harness.started).toHaveLength(0);
		expect(harness.tasks[0]?.status).toBe('failed');
	});

	it('選択した画質が一覧から消えていたら、既定へ落とさず失敗させる', async () => {
		// **一致しなかったことを「未指定」と混同しない。** 混同すると
		// resolveDownloadUrl が media.sourceUrl（HLS なら Master Playlist）へ
		// フォールバックし、動画のつもりでプレイリストを保存してしまう
		const harness = createHarness();
		const media = await harness.detectHls();
		await harness.enrich(media.dedupeKey, {
			variants: [{ id: 'v0', url: 'https://cdn.example.com/1080/index.m3u8', height: 1080 }],
		});

		await harness.manager.start(TAB_ID, {
			mediaId: media.id,
			variantKey: variantKey({ id: 'v9', url: 'https://cdn.example.com/gone.m3u8', height: 240 }),
		});

		expect(harness.jobs).toHaveLength(0);
		expect(harness.started).toHaveLength(0);
		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('選択した画質'),
		});
	});

	it('再試行までの間に画質が消えていたら失敗させる', async () => {
		// 再解析は再試行を待たない。覚えていた画質が無くなっていることがある
		const harness = createHarness();
		const media = await harness.detectHls();
		const chosen = { id: 'v1', url: 'https://cdn.example.com/720/index.m3u8', height: 720 };
		await harness.enrich(media.dedupeKey, {
			variants: [
				{ id: 'v0', url: 'https://cdn.example.com/1080/index.m3u8', height: 1080 },
				chosen,
			],
		});

		await harness.manager.start(TAB_ID, { mediaId: media.id, variantKey: variantKey(chosen) });
		const taskId = harness.tasks[0]?.id as string;
		await harness.manager.cancel(taskId);

		// 720p が消える
		await harness.enrich(media.dedupeKey, {
			variants: [{ id: 'v0', url: 'https://cdn.example.com/1080/index.m3u8', height: 1080 }],
		});
		await harness.manager.retry(taskId);

		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('選択した画質'),
		});
	});

	it('DRM 保護されたメディアは保存しない', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.enrich(media.dedupeKey, { drm: true });

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.started).toHaveLength(0);
		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('DRM'),
		});
	});

	it('HLS は Offscreen へ組み立てを依頼する', async () => {
		// Service Worker では URL.createObjectURL が使えない（要件定義 2.6）
		const harness = createHarness();
		const media = await harness.detectHls();

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.started).toHaveLength(0);
		expect(harness.jobs).toEqual([
			{
				taskId: 'task-1',
				manifestUrl: HLS_URL,
				format: 'hls',
				maxBytes: 64 * 1024 * 1024 * 1024,
				allowPrivateHosts: false,
			},
		]);
		// 依頼と同時に組み立て中にする。開始待ちの掃除に巻き込まれないように
		expect(harness.tasks[0]?.status).toBe('processing');
	});

	it('解析前の HLS は保存できない', async () => {
		// Master Playlist を渡すことになり、必ず失敗する
		const harness = createHarness();
		const media = await harness.detect(HLS_URL);

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.jobs).toHaveLength(0);
		expect(harness.tasks[0]?.status).toBe('failed');
	});

	it('UMP は雛形を添えて Offscreen へ依頼する', async () => {
		const harness = createHarness();
		const media = await harness.detectUmp();

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		// マニフェストが無いため、通常の組み立てには回さない
		expect(harness.jobs).toHaveLength(0);
		expect(harness.started).toHaveLength(0);
		expect(harness.umpJobs[0]).toMatchObject({
			taskId: 'task-1',
			capture: { url: UMP_URL, body: 'AAAA' },
		});
		expect(harness.tasks[0]?.status).toBe('processing');
	});

	it('UMP の雛形が届く前は保存操作を受け付けない', async () => {
		const harness = createHarness();
		const media = await harness.detectUmp({ withCapture: false });

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.umpJobs).toHaveLength(0);
		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('対応していません'),
		});
	});

	it('雛形が失われていたら始めない', async () => {
		// 雛形が無いと続きを求められず、途中までのファイルが出来る。
		// 開始までの間に Service Worker が停止して storage が空になる場合がある
		const harness = createHarness();
		const media = await harness.detectUmp();
		harness.captures.clear();

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.umpJobs).toHaveLength(0);
		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('再読み込み'),
		});
	});

	it('検出元がプライベートならプライベート宛を許す', async () => {
		const harness = createHarness();
		const media = await harness.detectHls('http://192.168.1.10/hls/index.m3u8');

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.jobs[0]?.allowPrivateHosts).toBe(true);
	});

	it('選択した品質のプレイリストを組み立て対象にする', async () => {
		const harness = createHarness();
		const media = await harness.detectHls();
		await harness.enrich(media.dedupeKey, {
			variants: [
				{ id: 'v0', url: 'https://cdn.example.com/1080/index.m3u8', height: 1080 },
				{ id: 'v1', url: 'https://cdn.example.com/720/index.m3u8', height: 720 },
			],
		});

		await harness.manager.start(TAB_ID, {
			mediaId: media.id,
			variantKey: variantKey({
				id: 'v1',
				url: 'https://cdn.example.com/720/index.m3u8',
				height: 720,
			}),
		});

		expect(harness.jobs[0]?.manifestUrl).toBe('https://cdn.example.com/720/index.m3u8');
	});

	it('推定サイズが上限を超えるなら取りかからない', async () => {
		// 桁違いの推定値は壊れたマニフェスト。始めてから落ちるより先に伝える
		const harness = createHarness();
		const media = await harness.detectHls();
		await harness.enrich(media.dedupeKey, {
			variants: [
				{
					id: 'v0',
					url: 'https://cdn.example.com/1080/index.m3u8',
					estimatedSize: 128 * 1024 * 1024 * 1024,
				},
			],
		});

		await harness.manager.start(TAB_ID, {
			mediaId: media.id,
			variantKey: variantKey({
				id: 'v0',
				url: 'https://cdn.example.com/1080/index.m3u8',
				estimatedSize: 128 * 1024 * 1024 * 1024,
			}),
		});

		expect(harness.jobs).toHaveLength(0);
		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('上限'),
		});
	});

	it('組み立てを依頼できなければ失敗にする', async () => {
		const harness = createHarness();
		harness.failAssemblyStart();
		const media = await harness.detectHls();

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.tasks[0]?.status).toBe('failed');
	});

	it('検出結果が消えていたら理由を残して失敗にする', async () => {
		const harness = createHarness();

		await harness.manager.start(TAB_ID, { mediaId: '1:https://cdn.example.com/gone.mp4' });

		expect(harness.started).toHaveLength(0);
		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('見つかりませんでした'),
		});
	});

	it('ブラウザに拒否されたら理由を残す', async () => {
		const harness = createHarness();
		harness.failStart({ reason: 'denied' });
		const media = await harness.detect(MP4_URL);

		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('拒否'),
		});
	});

	it('同じメディアの取得が進行中なら二重に始めない', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);

		await harness.manager.start(TAB_ID, { mediaId: media.id });
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.started).toHaveLength(1);
		expect(harness.tasks).toHaveLength(1);
	});

	it('終わったメディアはもう一度保存できる', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		harness.setSnapshots([
			{ downloadId: 1, state: 'complete', bytesReceived: 100, totalBytes: 100 },
		]);
		await harness.manager.refresh();
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.started).toHaveLength(2);
	});
});

describe('進捗の取り込み', () => {
	it('問い合わせた現況をタスクへ反映して通知する', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });
		harness.broadcasts.length = 0;

		harness.setSnapshots([
			{ downloadId: 1, state: 'in-progress', bytesReceived: 512, totalBytes: 1_024 },
		]);
		await harness.manager.refresh();

		expect(harness.tasks[0]).toMatchObject({ progress: 50, downloadedBytes: 512 });
		expect(harness.broadcasts).toHaveLength(1);
	});

	it('変化がなければ通知しない', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		harness.setSnapshots([
			{ downloadId: 1, state: 'in-progress', bytesReceived: 512, totalBytes: 1_024 },
		]);
		await harness.manager.refresh();
		harness.broadcasts.length = 0;
		await harness.manager.refresh();

		expect(harness.broadcasts).toHaveLength(0);
	});

	it('履歴から消されたダウンロードを進行中のまま残さない', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		// 問い合わせても返らない状態にする
		harness.setSnapshots([]);
		await harness.manager.refresh();

		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('取得できなくなりました'),
		});
	});

	it('依頼できないまま残ったタスクを一定時間で諦める', async () => {
		// 依頼の直前に Service Worker が停止すると browserDownloadId を持たない
		// タスクが残る。問い合わせ対象にならないので放置すると 0% で固まる
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		harness.failStart({ reason: 'unknown', detail: 'stopped' });
		await harness.manager.start(TAB_ID, { mediaId: media.id });
		harness.strandTask();

		harness.advance(5 * 60_000);
		await harness.manager.refresh();

		expect(harness.tasks[0]?.status).toBe('failed');
	});

	it('拡張機能と無関係なダウンロードの通知は無視する', async () => {
		const harness = createHarness();
		harness.setSnapshots([{ downloadId: 99, state: 'complete', bytesReceived: 1 }]);

		await harness.manager.handleBrowserChange(99);

		expect(harness.tasks).toHaveLength(0);
	});

	it('完了の通知で状態を完了にする', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		harness.setSnapshots([
			{ downloadId: 1, state: 'complete', bytesReceived: 1_024, totalBytes: 1_024 },
		]);
		await harness.manager.handleBrowserChange(1);

		expect(harness.tasks[0]).toMatchObject({ status: 'completed', progress: 100 });
	});
});

describe('組み立ての通知', () => {
	async function startAssembly() {
		const harness = createHarness();
		const media = await harness.detectHls();
		await harness.manager.start(TAB_ID, { mediaId: media.id });
		return { harness, taskId: harness.tasks[0]?.id as string };
	}

	it('進捗をセグメントの本数から出す', async () => {
		const { harness, taskId } = await startAssembly();

		await harness.manager.handleAssemblyProgress(taskId, 3, 4, 300);

		expect(harness.tasks[0]).toMatchObject({
			status: 'processing',
			progress: 75,
			downloadedBytes: 300,
		});
	});

	it('組み立てが終わったらブラウザへ保存を依頼する', async () => {
		const { harness, taskId } = await startAssembly();

		await harness.manager.handleAssemblyDone(taskId, 'blob:chrome-extension://x/abc', 1_234, 'ts');

		expect(harness.started[0]?.url).toBe('blob:chrome-extension://x/abc');
		expect(harness.tasks[0]).toMatchObject({
			status: 'downloading',
			objectUrl: 'blob:chrome-extension://x/abc',
			totalBytes: 1_234,
		});
	});

	it('fMP4 として組み上がったら拡張子を mp4 に直す', async () => {
		// タスクを作る時点では Media Playlist を読んでいないため、HLS は
		// 一律 .ts になっている。fMP4 を .ts で保存するとプレイヤーが開けない
		const { harness, taskId } = await startAssembly();

		await harness.manager.handleAssemblyDone(taskId, 'blob:chrome-extension://x/abc', 10, 'mp4');

		expect(harness.tasks[0]?.filename.endsWith('.mp4')).toBe(true);
		expect(harness.started[0]?.filename.endsWith('.mp4')).toBe(true);
	});

	it('TS のままなら拡張子を変えない', async () => {
		const { harness, taskId } = await startAssembly();
		const before = harness.tasks[0]?.filename;

		await harness.manager.handleAssemblyDone(taskId, 'blob:chrome-extension://x/abc', 10, 'ts');

		expect(harness.tasks[0]?.filename).toBe(before);
	});

	it('保存し終えたらオブジェクト URL を解放する', async () => {
		// 抱えたままにするとメモリに残り続ける
		const { harness, taskId } = await startAssembly();
		await harness.manager.handleAssemblyDone(taskId, 'blob:chrome-extension://x/abc', 1_234, 'ts');

		harness.setSnapshots([
			{ downloadId: 1, state: 'complete', bytesReceived: 1_234, totalBytes: 1_234 },
		]);
		await harness.manager.refresh();

		expect(harness.released).toEqual(['blob:chrome-extension://x/abc']);
	});

	it('中止済みのタスクの結果は捨てる', async () => {
		const { harness, taskId } = await startAssembly();
		await harness.manager.cancel(taskId);

		await harness.manager.handleAssemblyDone(taskId, 'blob:chrome-extension://x/abc', 1_234, 'ts');

		expect(harness.started).toHaveLength(0);
		expect(harness.released).toEqual(['blob:chrome-extension://x/abc']);
	});

	it('失敗の理由をそのまま記録する', async () => {
		// 理由は Offscreen 側でユーザー向けの文言にしてある
		const { harness, taskId } = await startAssembly();

		await harness.manager.handleAssemblyFailed(taskId, 'fMP4 セグメントの HLS には未対応です');

		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: 'fMP4 セグメントの HLS には未対応です',
		});
	});

	it('知らないタスクの通知は無視する', async () => {
		const { harness } = await startAssembly();

		await harness.manager.handleAssemblyProgress('unknown', 1, 2, 10);
		await harness.manager.handleAssemblyFailed('unknown', '失敗');

		expect(harness.tasks[0]).toMatchObject({ status: 'processing', progress: 0 });
	});

	it('組み立て中の中止で Offscreen へも伝える', async () => {
		const { harness, taskId } = await startAssembly();
		await harness.manager.handleAssemblyProgress(taskId, 1, 4, 100);

		await harness.manager.cancel(taskId);

		expect(harness.cancelledJobs).toEqual([taskId]);
		expect(harness.tasks[0]?.status).toBe('cancelled');
	});

	it('進捗が一度も届かなくても開始待ちの掃除にかからない', async () => {
		// プレイリストの取得と 1 本目のセグメントだけで 60 秒に届きうる
		const { harness } = await startAssembly();

		harness.advance(120_000);
		await harness.manager.refresh();

		expect(harness.tasks[0]?.status).toBe('processing');
	});

	it('保存を開始できなければオブジェクト URL を解放する', async () => {
		const { harness, taskId } = await startAssembly();
		harness.failStart({ reason: 'denied' });

		await harness.manager.handleAssemblyDone(taskId, 'blob:chrome-extension://x/abc', 10, 'ts');

		expect(harness.tasks[0]?.status).toBe('failed');
		expect(harness.released).toEqual(['blob:chrome-extension://x/abc']);
	});

	it('保存中のオブジェクト URL はタブを閉じても解放しない', async () => {
		// 読み込み中に失効させると、保存されたファイルが壊れる
		const { harness, taskId } = await startAssembly();
		await harness.manager.handleAssemblyDone(taskId, 'blob:chrome-extension://x/abc', 10, 'ts');

		await harness.manager.forgetTab(TAB_ID);

		expect(harness.released).toEqual([]);
		expect(harness.tasks).toHaveLength(1);
	});

	it('タブを閉じた後でも保存の完了を見届けて解放する', async () => {
		const { harness, taskId } = await startAssembly();
		await harness.manager.handleAssemblyDone(taskId, 'blob:chrome-extension://x/abc', 10, 'ts');
		await harness.manager.forgetTab(TAB_ID);

		harness.setSnapshots([{ downloadId: 1, state: 'complete', bytesReceived: 10, totalBytes: 10 }]);
		await harness.manager.refresh();

		expect(harness.released).toEqual(['blob:chrome-extension://x/abc']);
	});

	it('保存が始まっていないタスクはタブを閉じたら解放する', async () => {
		const { harness, taskId } = await startAssembly();
		harness.failStart({ reason: 'denied' });
		await harness.manager.handleAssemblyDone(taskId, 'blob:chrome-extension://x/abc', 10, 'ts');
		harness.released.length = 0;

		await harness.manager.forgetTab(TAB_ID);

		expect(harness.tasks).toHaveLength(0);
	});

	it('組み立て中にタブを閉じたら Offscreen へ中止を伝える', async () => {
		const { harness, taskId } = await startAssembly();

		await harness.manager.forgetTab(TAB_ID);

		expect(harness.cancelledJobs).toEqual([taskId]);
	});
});

describe('cancel / retry', () => {
	it('進行中の取得を止めて状態を中止にする', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		const taskId = harness.tasks[0]?.id as string;
		await harness.manager.cancel(taskId);

		expect(harness.cancelled).toEqual([1]);
		expect(harness.tasks[0]?.status).toBe('cancelled');
	});

	it('終わったタスクは中止しない', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });
		const taskId = harness.tasks[0]?.id as string;
		await harness.manager.cancel(taskId);
		harness.cancelled.length = 0;

		await harness.manager.cancel(taskId);

		expect(harness.cancelled).toHaveLength(0);
	});

	it('中止したタスクをやり直せる', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });
		const taskId = harness.tasks[0]?.id as string;
		await harness.manager.cancel(taskId);

		await harness.manager.retry(taskId);

		expect(harness.started).toHaveLength(2);
		expect(harness.tasks).toHaveLength(1);
		expect(harness.tasks[0]).toMatchObject({ id: taskId, status: 'downloading' });
	});

	it('やり直し時にメディアが消えていたら理由を残す', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });
		const taskId = harness.tasks[0]?.id as string;
		await harness.manager.cancel(taskId);
		await harness.registry.clearTab(TAB_ID);

		await harness.manager.retry(taskId);

		expect(harness.started).toHaveLength(1);
		expect(harness.tasks[0]).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('見つかりませんでした'),
		});
	});

	it('進行中のタスクはやり直さない', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		await harness.manager.retry(harness.tasks[0]?.id as string);

		expect(harness.started).toHaveLength(1);
	});
});

describe('タブ単位の扱い', () => {
	it('当該タブのタスクを新しい順で返す', async () => {
		const harness = createHarness();
		const first = await harness.detect(MP4_URL);
		const second = await harness.detect('https://cdn.example.com/other.mp4');

		await harness.manager.start(TAB_ID, { mediaId: first.id });
		await harness.manager.start(TAB_ID, { mediaId: second.id });

		const listed = await harness.manager.listByTab(TAB_ID);
		expect(listed.map((task) => task.mediaId)).toEqual([second.id, first.id]);
		expect(await harness.manager.listByTab(999)).toEqual([]);
	});

	it('タブを閉じたらそのタブのタスクを外す', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		await harness.manager.forgetTab(TAB_ID);

		expect(harness.tasks).toHaveLength(0);
		expect(harness.broadcasts.at(-1)).toEqual({ tabId: TAB_ID, tasks: [] });
	});

	it('上限超過で捨てたタスクのタブへも通知する', async () => {
		// 捨てられた側のタブでポップアップが開いていると、消えたはずのタスクを
		// 表示し続けてしまう
		const OTHER_TAB = 2;
		const harness = createHarness();
		harness.seedTasks(
			Array.from({ length: 1_000 }, (_, index) => ({
				id: `old-${index}`,
				mediaId: `2:https://cdn.example.com/${index}.mp4`,
				tabId: OTHER_TAB,
				filename: `${index}.mp4`,
				status: 'completed' as const,
				progress: 100,
				startedAt: 10 + index,
			})),
		);

		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });

		expect(harness.tasks).toHaveLength(1_000);
		expect(harness.broadcasts.map((entry) => entry.tabId)).toContain(OTHER_TAB);
	});

	it('関係のないタブを閉じても通知しない', async () => {
		const harness = createHarness();
		const media = await harness.detect(MP4_URL);
		await harness.manager.start(TAB_ID, { mediaId: media.id });
		harness.broadcasts.length = 0;

		await harness.manager.forgetTab(999);

		expect(harness.tasks).toHaveLength(1);
		expect(harness.broadcasts).toHaveLength(0);
	});
});

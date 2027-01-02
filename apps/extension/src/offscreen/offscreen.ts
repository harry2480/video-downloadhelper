import { parseMpd } from '../media/dash/parser';
import { detectPlaylistKind, parseMediaPlaylist } from '../media/hls/parser';
import type { ParsedMediaPlaylist } from '../media/hls/types';
import { looksLikeWebPage, WEB_PAGE_HEAD_BYTES } from '../media/web-page';
import { planDashDownload } from '../processor/dash-download';
import type { MediaContainer, PlannedSegment } from '../processor/download-plan';
import { planHlsDownload } from '../processor/hls-download';
import { createRunRegistry, type RunToken } from '../processor/run-registry';
import { downloadSegments, type SegmentDownloadError } from '../processor/segment-download';
import {
	type BackgroundToOffscreen,
	type OffscreenToBackground,
	parseAssemblyCommand,
} from '../shared/messages';
import type { SegmentFetchFailure } from '../shared/ports/segment-fetcher.port';
import type { SegmentSinkPort } from '../shared/ports/segment-sink.port';
import { createDecryptor } from './decryptor.adapter';
import { createFfmpegRunner } from './ffmpeg-runner';
import {
	type AssemblyFile,
	clearAbandoned,
	createAssemblyFile,
	releaseObjectUrl,
} from './opfs-store';
import { createRefererSession, type RefererSession } from './referer-session';
import { createSegmentFetcher } from './segment-fetcher';

/**
 * Offscreen Document のエントリ兼 Composition Root。
 *
 * Manifest V3 の Service Worker では `URL.createObjectURL` が使えないため、
 * セグメント結合・Blob 生成・オブジェクト URL 発行はここで行う。
 * Service Worker が停止しても処理が続く場所でもある（要件定義 2.7）。
 *
 * **ここは実行コンテキスト層。** 取得制御と保存可否の判定は
 * `processor/` `media/` の純粋なロジックに任せ、ここは副作用の配線に徹する。
 *
 * **取得したセグメントはメモリに溜めない。** 順番が来たものから OPFS 上の
 * ファイルへ書き出す（`opfs-store.ts`）。ファイルの大きさがそのまま
 * メモリの上限になるのを避けるため。
 */

const FETCH_FAILED = '動画のデータを取得できませんでした';
const REJECTED = 'サーバーに拒否されました（認証や有効期限が原因の可能性があります）';
const WEB_PAGE =
	'動画の代わりに Web ページが返ってきました（ページを再読み込みしてからお試しください）';
const KEY_FAILED = '復号鍵を取得できませんでした';
const DECRYPT_FAILED = 'セグメントを復号できませんでした';
const RANGE_FAILED = '配信側がバイトレンジ指定に対応していませんでした';
const WRITE_FAILED = 'ディスクへ書き出せませんでした（空き容量を確認してください）';
const MUX_FAILED = '映像と音声を結合できませんでした';
const PLAYLIST_FAILED = 'マニフェストを取得できませんでした';
const NOT_A_PLAYLIST = 'プレイリストとして解析できませんでした';
const NOT_AN_MPD = 'MPD として解析できませんでした';
const MASTER_PLAYLIST = '画質を選び直してからもう一度お試しください';
const TOO_LARGE = 'サイズが上限を超えたため中止しました';
const CANCELLED = 'ダウンロードを中止しました';

type AssembleCommand = Extract<BackgroundToOffscreen, { kind: 'assemble' }>;

type AssemblyPlan = {
	segments: readonly PlannedSegment[];
	/** 音声が別立ての場合の並び。あるなら結合が要る */
	audioSegments?: readonly PlannedSegment[];
	container: MediaContainer;
};

/** 出力するコンテナに対応する MIME タイプ。 */
const MIME_BY_CONTAINER: Record<MediaContainer, string> = {
	ts: 'video/mp2t',
	mp4: 'video/mp4',
};

/**
 * 映像と音声を結合する場合の上限（バイト）。
 *
 * **これは ffmpeg.wasm 側の制約で、こちらの方針ではない。** wasm は 32bit で
 * アドレス空間が 2GB しかなく、出来上がった mp4 は一度そのメモリへ載る。
 * 結合が要らない経路（HLS、映像と音声が同じ Representation の DASH）は
 * OPFS へ逐次書き込むだけなので、この上限は掛からない。
 */
const MAX_MUX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * 進行中の組み立て。
 *
 * 同じタスク ID で走り直したときに旧実行と混ざらないよう、世代で区別する
 * （`processor/run-registry.ts`）。
 */
const runs = createRunRegistry();

/**
 * 進捗を通知する間隔（ms）。
 *
 * 1 本ごとに通知すると、セグメント数と同じ回数だけ Service Worker を起こし、
 * storage への書き込みと Popup への配信が走る。
 */
const PROGRESS_INTERVAL_MS = 500;

function notify(message: OffscreenToBackground): void {
	// Service Worker が停止していても、送信で起こされる
	void chrome.runtime.sendMessage(message).catch(() => {
		// 受け手が居ない場合に投げる。組み立て自体は続ける
	});
}

function fail(taskId: string, run: RunToken, reason: string): void {
	// 旧実行の失敗で、走り直している実行を巻き込まない
	if (!runs.isCurrent(taskId, run)) return;

	runs.end(taskId, run);
	notify({ kind: 'assembly-failed', taskId, reason });
}

/**
 * 組み立ての結果を伝える。
 *
 * **送れなかったら自分で解放する。** 受け手が居なければ、このファイルを
 * 片付けられる者が居なくなる（Offscreen Document は閉じない）。
 */
function notifyDone(
	taskId: string,
	objectUrl: string,
	bytes: number,
	container?: MediaContainer,
): void {
	const message: OffscreenToBackground = {
		kind: 'assembly-done',
		taskId,
		objectUrl,
		bytes,
		...(container !== undefined && { container }),
	};
	void chrome.runtime.sendMessage(message).catch(() => {
		void releaseObjectUrl(objectUrl);
	});
}

/**
 * 取得の失敗を、そのままユーザーへ出せる文言にする。
 *
 * 引数を `SegmentDownloadError` で受けて網羅させる。緩い型にすると、
 * 種別を足したときに既定の文言へ黙って丸まる。
 */
function describeFailure(error: SegmentDownloadError): string {
	switch (error.type) {
		case 'too-large':
			return TOO_LARGE;
		case 'key-failed':
			return KEY_FAILED;
		case 'decrypt-failed':
			return DECRYPT_FAILED;
		case 'write-failed':
			return WRITE_FAILED;
		case 'cancelled':
			return CANCELLED;
		case 'fetch-failed':
			return describeFetchFailure(error.failure);
	}
}

function describeFetchFailure(failure: SegmentFetchFailure): string {
	if (failure.reason === 'range-not-satisfied') return RANGE_FAILED;
	if (failure.reason === 'web-page') return WEB_PAGE;
	if (failure.reason === 'http-error' && (failure.status === 401 || failure.status === 403)) {
		return REJECTED;
	}
	return FETCH_FAILED;
}

/**
 * マニフェストを解析して保存計画を作る。
 *
 * 形式ごとの違いはここだけに閉じる。取得と結合から先は共通。
 */
function buildPlan(
	command: AssembleCommand,
	text: string,
	audioText?: string,
): { ok: true; value: AssemblyPlan } | { ok: false; reason: string } {
	const { manifestUrl, allowPrivateHosts } = command;

	if (command.format === 'dash') {
		const parsed = parseMpd(text, manifestUrl);
		if (!parsed.ok) return { ok: false, reason: NOT_AN_MPD };

		const plan = planDashDownload(parsed.value, {
			allowPrivateHosts,
			// 結合できる環境なので、映像と音声が分かれていても保存できる
			canMux: true,
			// 1 本で全体を成す構成（SegmentBase）では、セグメント 1 本ぶんの
			// 上限では足りない。全体の上限をそのまま許す
			singleSegmentMaxBytes: command.maxBytes,
			...(command.representationId !== undefined && {
				representationId: command.representationId,
			}),
		});
		return plan.ok ? { ok: true, value: plan.value } : { ok: false, reason: plan.error.reason };
	}

	// Master Playlist を渡されたら、画質が未確定のまま押されている
	if (detectPlaylistKind(text) === 'master') return { ok: false, reason: MASTER_PLAYLIST };

	const parsed = parseMediaPlaylist(text, manifestUrl);
	if (!parsed.ok) return { ok: false, reason: NOT_A_PLAYLIST };

	let audioPlaylist: ParsedMediaPlaylist | undefined;
	if (command.audioManifestUrl !== undefined) {
		if (audioText === undefined || detectPlaylistKind(audioText) !== 'media') {
			return { ok: false, reason: NOT_A_PLAYLIST };
		}
		const parsedAudio = parseMediaPlaylist(audioText, command.audioManifestUrl);
		if (!parsedAudio.ok) return { ok: false, reason: NOT_A_PLAYLIST };
		audioPlaylist = parsedAudio.value;
	}

	const plan = planHlsDownload(parsed.value, {
		allowPrivateHosts,
		...(audioPlaylist !== undefined && { audioPlaylist, canMux: true }),
	});
	return plan.ok ? { ok: true, value: plan.value } : { ok: false, reason: plan.error.reason };
}

/**
 * 依頼された取得を行う。
 *
 * Referer のルールは、成否によらずこの実行の終わりに外す。
 */
async function runCommand(command: AssembleCommand): Promise<void> {
	const referer = createRefererSession(command.observedReferrer);
	try {
		await (command.format === 'direct'
			? downloadDirect(command, referer)
			: assemble(command, referer));
	} finally {
		await referer.close();
	}
}

/** 動画ファイルをそのまま取得する。解析も結合もしない。 */
async function downloadDirect(command: AssembleCommand, referer: RefererSession): Promise<void> {
	const { taskId, allowPrivateHosts, maxBytes } = command;
	const token = runs.start(taskId);
	const file = await createAssemblyFile();
	let lastNotifiedAt = 0;

	try {
		const result = await createSegmentFetcher({ allowPrivateHosts, referer }).downloadFile(
			command.manifestUrl,
			{
				sink: file.sink,
				maxBytes,
				isCancelled: () => token.cancelled || !runs.isCurrent(taskId, token),
				onProgress: (bytes, total) => {
					const now = Date.now();
					if (now - lastNotifiedAt < PROGRESS_INTERVAL_MS || !runs.isCurrent(taskId, token)) return;

					lastNotifiedAt = now;
					notify({ kind: 'assembly-progress', taskId, completed: bytes, total: total ?? 0, bytes });
				},
			},
		);

		if (!result.ok || !runs.isCurrent(taskId, token)) {
			await file.discard();
			if (!result.ok) fail(taskId, token, describeFailure(result.error));
			return;
		}

		// 名前は拡張子まで決まっている。中身の種類は断定しない
		const published = await file.publish('application/octet-stream');
		// 書き終えるのを待つ間に、中止して走り直されていることがある
		if (!runs.isCurrent(taskId, token)) {
			await releaseObjectUrl(published.objectUrl);
			return;
		}
		runs.end(taskId, token);
		notifyDone(taskId, published.objectUrl, published.bytes);
	} catch (error) {
		await file.discard();
		throw error;
	}
}

/**
 * 組み立て済みのファイルを保存する。
 *
 * **`chrome.downloads.download` ではなくリンクを使う。** 理由は
 * `background/download.adapter.ts` を参照。
 */
function saveObjectUrl(objectUrl: string, filename: string): void {
	const link = document.createElement('a');
	link.href = objectUrl;
	link.download = filename;
	link.click();
}

async function assemble(command: AssembleCommand, referer: RefererSession): Promise<void> {
	const { taskId, manifestUrl, maxBytes, allowPrivateHosts } = command;

	const run = runs.start(taskId);
	// 取得の宛先は依頼ごとに決まる。使い回さず、この実行のためだけに作る
	const fetcher = createSegmentFetcher({ allowPrivateHosts, referer });

	const manifest = await fetcher.fetchText(manifestUrl);
	if (!manifest.ok) {
		fail(taskId, run, PLAYLIST_FAILED);
		return;
	}

	let audioText: string | undefined;
	if (command.audioManifestUrl !== undefined) {
		const audioManifest = await fetcher.fetchText(command.audioManifestUrl);
		if (!audioManifest.ok) {
			fail(taskId, run, PLAYLIST_FAILED);
			return;
		}
		audioText = audioManifest.text;
	}

	const plan = buildPlan(command, manifest.text, audioText);
	if (!plan.ok) {
		// 解析できなかったときだけ見る。コメントで始まる MPD を巻き込まないため
		const head = new TextEncoder().encode(manifest.text.slice(0, WEB_PAGE_HEAD_BYTES));
		fail(taskId, run, looksLikeWebPage(head) ? WEB_PAGE : plan.reason);
		return;
	}

	// 音声が別立てなら、その本数も進捗の分母に入れる
	const audioPlan = plan.value.audioSegments ?? [];
	const needsMux = audioPlan.length > 0;
	const total = plan.value.segments.length + audioPlan.length;
	let lastNotifiedAt = 0;
	let fetchedBefore = 0;
	let bytesBefore = 0;

	/** 取得の共通設定。映像と音声で 2 回呼ぶため関数にする。 */
	const fetchAll = (segments: readonly PlannedSegment[], sink: SegmentSinkPort, limit: number) =>
		downloadSegments({
			segments,
			fetcher,
			sink,
			// 暗号化されていなければ使われない。作るだけなら副作用はない
			decryptor: createDecryptor(),
			maxBytes: limit,
			onProgress: (completed, bytes) => {
				if (!runs.isCurrent(taskId, run)) return;

				const done = fetchedBefore + completed;
				const now = Date.now();
				if (done < total && now - lastNotifiedAt < PROGRESS_INTERVAL_MS) return;

				lastNotifiedAt = now;
				notify({
					kind: 'assembly-progress',
					taskId,
					completed: done,
					total,
					bytes: bytesBefore + bytes,
				});
			},
			// 走り直された旧実行も、ここで自分から降りる
			isCancelled: () => run.cancelled || !runs.isCurrent(taskId, run),
		});

	/** この実行で開いた書き込み先。渡しそびれたものを必ず消すために覚える。 */
	const opened = new Set<AssemblyFile>();
	async function open(): Promise<AssemblyFile> {
		const file = await createAssemblyFile();
		opened.add(file);
		return file;
	}
	async function discardOpened(): Promise<void> {
		for (const file of opened) await file.discard();
		opened.clear();
	}

	try {
		// **結合が要るときだけ ffmpeg の制約に合わせる。** 要らない経路は
		// ディスクへ流すだけなので、依頼された上限をそのまま使う
		const limit = needsMux ? Math.min(maxBytes, MAX_MUX_BYTES) : maxBytes;

		const videoFile = await open();
		const video = await fetchAll(plan.value.segments, videoFile.sink, limit);
		if (!video.ok) {
			await discardOpened();
			fail(taskId, run, describeFailure(video.error));
			return;
		}

		let output = videoFile;

		if (needsMux) {
			fetchedBefore = plan.value.segments.length;
			bytesBefore = video.value.bytes;

			const audioFile = await open();
			const audio = await fetchAll(audioPlan, audioFile.sink, limit - video.value.bytes);
			if (!audio.ok) {
				await discardOpened();
				fail(taskId, run, describeFailure(audio.error));
				return;
			}

			// **結合してから 1 本にする。** 映像だけを保存すると
			// 「音の出ない動画」が黙って出来上がる
			const muxed = await createFfmpegRunner().mux(
				await videoFile.close(),
				await audioFile.close(),
			);
			if (!muxed.ok) {
				await discardOpened();
				fail(taskId, run, MUX_FAILED);
				return;
			}

			const merged = await open();
			await merged.sink.write(muxed.value);
			output = merged;
		}

		// **中身に合った MIME タイプを付ける。** fMP4 を video/mp2t として
		// 保存すると、保存先によっては拡張子まで書き換えられる
		const published = await output.publish(MIME_BY_CONTAINER[plan.value.container]);

		// ここから先の実体はオブジェクト URL が抱える。片付け対象から外す
		opened.delete(output);
		await discardOpened();

		// 走り直された旧実行の結果は渡さない。渡すと新しい実行の結果として扱われる
		if (!runs.isCurrent(taskId, run)) {
			await releaseObjectUrl(published.objectUrl);
			return;
		}

		runs.end(taskId, run);
		notifyDone(taskId, published.objectUrl, published.bytes, plan.value.container);
	} catch (error) {
		// 途中で投げても書きかけを残さない
		await discardOpened();
		throw error;
	}
}

// 前回の実行が残した書きかけを消す。この時点で有効なオブジェクト URL は無い
void clearAbandoned();

chrome.runtime.onMessage.addListener((raw, sender) => {
	// 送信元を検証する。Background 以外から動かされないための防壁。
	// Content Script は拡張機能の ID を名乗れるが、その場合 tab を持つ
	if (sender.id !== chrome.runtime.id || sender.tab !== undefined) return false;

	const command = parseAssemblyCommand(raw);
	if (command === undefined) return false;

	if (command.kind === 'assemble') {
		void runCommand(command).catch(() => {
			// 例外で降りたときも、走っている実行として残さない
			const run = runs.start(command.taskId);
			fail(command.taskId, run, FETCH_FAILED);
		});
		return false;
	}

	if (command.kind === 'cancel-assembly') {
		runs.cancel(command.taskId);
		return false;
	}

	if (command.kind === 'save-object-url') {
		saveObjectUrl(command.objectUrl, command.filename);
		return false;
	}

	void releaseObjectUrl(command.objectUrl);
	return false;
});

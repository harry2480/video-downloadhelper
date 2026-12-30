import { isSabrEndpointUrl } from '../media/ump/endpoint';
import {
	createUmpSession,
	type UmpFormatSummary,
	type UmpSessionError,
} from '../processor/ump-download';
import { decodeBase64 } from '../shared/base64';
import type { MuxerPort } from '../shared/ports/muxer.port';
import type { SegmentFetchFailure } from '../shared/ports/segment-fetcher.port';
import type { SabrCapture } from '../shared/types';
import { err, ok, type Result } from '../shared/utils';
import type { AssemblyFile } from './opfs-store';
import type { OffscreenFetcher } from './segment-fetcher';

/**
 * UMP（SABR）配信の取得と結合。
 *
 * HLS / DASH と違い、取得は「持っている範囲を申告して続きをもらう」対話に
 * なる（`processor/ump-download.ts`）。ここはその対話の副作用側で、
 * 通信・OPFS への書き出し・結合の配線だけを担う。
 *
 * **完成を確認できないものを成功にしない。** 途中までのファイルを保存すると、
 * 見た目には保存できたのに再生が途中で終わる。判断は取得制御側が持ち、
 * ここはその結果を文言へ変えて返す。
 */

/** 1 回の保存で送るリクエスト数の上限。終わらない対話を打ち切る。 */
const MAX_REQUESTS = 2_000;

/**
 * 映像と音声を結合する場合の上限（バイト）。
 *
 * ffmpeg.wasm は 32bit で、出来上がった mp4 が一度そのメモリへ載る
 * （`offscreen/offscreen.ts` と同じ制約）。
 */
const MAX_MUX_BYTES = 2 * 1024 * 1024 * 1024;

const INVALID_CAPTURE = '配信の取得情報を読み取れませんでした';
const BLOCKED_TARGET = '配信元以外への転送を指示されたため中止しました';
const EXPIRED =
	'配信の取得情報の期限が切れています（ページを再読み込みして再生してからお試しください）';
const FETCH_FAILED = '配信データを取得できませんでした';
const SABR_FAILED = '配信側がエラーを返しました';
const COMPRESSED = '圧縮された配信のため保存できません';
const INCOMPLETE = '最後まで取得できたことを確認できなかったため中止しました';
const UNKNOWN_STREAMS = '映像と音声の組み合わせを判別できませんでした';
const MISSING_AUDIO =
	'音声を取得できませんでした（ページで動画を再生してからもう一度お試しください）';
const MISSING_VIDEO =
	'映像を取得できませんでした（ページで動画を再生してからもう一度お試しください）';
const WRITE_FAILED = 'ディスクへ書き出せませんでした（空き容量を確認してください）';
const MUX_FAILED = '映像と音声を結合できませんでした';
const MUX_TOO_LARGE = '結合が必要な保存の上限（約 2GB）を超えました';
const TOO_LARGE = 'サイズが上限を超えたため中止しました';
const CANCELLED = 'ダウンロードを中止しました';

export type UmpAssemblyOptions = {
	capture: SabrCapture;
	/** 合計サイズの上限（バイト） */
	maxBytes: number;
	fetcher: OffscreenFetcher;
	/** 書き出し先を 1 つ開く。呼び出し側が後片付けの責任を持つ */
	openFile: () => Promise<AssemblyFile>;
	muxer: MuxerPort;
	isCancelled: () => boolean;
	/** 進捗。completed / total は再生位置（ミリ秒） */
	onProgress: (progress: { completed: number; total: number; bytes: number }) => void;
};

/** 取得できたファイル 1 本。呼び出し側がオブジェクト URL を発行する。 */
export type UmpAssemblyResult = {
	file: AssemblyFile;
};

/** 理由はそのままユーザーへ出せる文言にしてある。 */
export type UmpAssemblyFailure = { reason: string };

function describeFetchFailure(failure: SegmentFetchFailure): string {
	// 署名付きの取得情報は時間で切れる。取り直せることを伝える
	if (failure.reason === 'http-error' && (failure.status === 403 || failure.status === 401)) {
		return EXPIRED;
	}
	return FETCH_FAILED;
}

function describeSessionError(error: UmpSessionError): string {
	switch (error.type) {
		case 'invalid-response':
			return INVALID_CAPTURE;
		case 'blocked-redirect':
			return BLOCKED_TARGET;
		case 'sabr-error':
			return SABR_FAILED;
		case 'compressed':
			return COMPRESSED;
		case 'too-many-formats':
			return UNKNOWN_STREAMS;
		case 'incomplete':
			return INCOMPLETE;
		case 'too-large':
			return TOO_LARGE;
	}
}

export async function runUmpAssembly(
	options: UmpAssemblyOptions,
): Promise<Result<UmpAssemblyResult, UmpAssemblyFailure>> {
	const { capture, fetcher, openFile, muxer, isCancelled, onProgress } = options;

	// 雛形はページ由来。**取得の直前にもう一度、宛先と形を確かめる**
	if (!isSabrEndpointUrl(capture.url)) return err({ reason: BLOCKED_TARGET });

	const template = decodeBase64(capture.body);
	if (template === undefined) return err({ reason: INVALID_CAPTURE });

	const session = createUmpSession({
		url: capture.url,
		template,
		maxBytes: options.maxBytes,
	});

	/** 系統ごとの書き出し先。映像と音声で 1 本ずつになる */
	const files = new Map<string, AssemblyFile>();
	let complete = false;

	for (let attempt = 0; attempt < MAX_REQUESTS && !complete; attempt += 1) {
		if (isCancelled()) return err({ reason: CANCELLED });

		const request = session.nextRequest();
		if (!request.ok) return err({ reason: INVALID_CAPTURE });

		// 転送指示で URL が差し替わる。差し替わった先も配信元に限る
		if (!isSabrEndpointUrl(request.value.url)) return err({ reason: BLOCKED_TARGET });

		const response = await fetcher.postBytes(request.value.url, request.value.body);
		if (!response.ok) return err({ reason: describeFetchFailure(response.error) });

		const outcome = session.handleResponse(response.value);
		if (!outcome.ok) return err({ reason: describeSessionError(outcome.error) });

		for (const write of outcome.value.writes) {
			const existing = files.get(write.formatKey);
			const file = existing ?? (await openFile());
			if (existing === undefined) files.set(write.formatKey, file);

			try {
				await file.sink.write(write.bytes);
			} catch {
				return err({ reason: WRITE_FAILED });
			}
		}

		const progress = session.progress();
		onProgress({ ...progress, bytes: session.receivedBytes() });

		complete = outcome.value.complete;
	}

	if (!complete) return err({ reason: INCOMPLETE });

	return finish(session.formats(), files, muxer, session.receivedBytes(), openFile);
}

/**
 * 取得できた系統を 1 本のファイルにまとめる。
 *
 * 映像と音声が別々に届いた場合は結合する。**映像だけを保存しない。**
 * 音の出ない動画が出来上がっても、保存自体は成功したように見えてしまう。
 */
async function finish(
	formats: readonly UmpFormatSummary[],
	files: Map<string, AssemblyFile>,
	muxer: MuxerPort,
	totalBytes: number,
	openFile: () => Promise<AssemblyFile>,
): Promise<Result<UmpAssemblyResult, UmpAssemblyFailure>> {
	const written = formats.filter((format) => files.has(format.key));

	const single = written[0];
	if (written.length === 1 && single !== undefined) {
		// **片側だけを保存しない。** 映像だけなら音の出ない動画が、音声だけなら
		// 動画のつもりの音声ファイルが、成功として出来上がる。
		// 判別できない形式（unknown）は、1 本で完結している可能性があるため通す
		if (single.kind === 'video') return err({ reason: MISSING_AUDIO });
		if (single.kind === 'audio') return err({ reason: MISSING_VIDEO });

		const file = files.get(single.key);
		return file === undefined ? err({ reason: INCOMPLETE }) : ok({ file });
	}

	const video = written.find((format) => format.kind === 'video');
	const audio = written.find((format) => format.kind === 'audio');
	if (written.length !== 2 || video === undefined || audio === undefined) {
		return err({ reason: UNKNOWN_STREAMS });
	}

	const videoFile = files.get(video.key);
	const audioFile = files.get(audio.key);
	if (videoFile === undefined || audioFile === undefined) return err({ reason: UNKNOWN_STREAMS });

	if (totalBytes > MAX_MUX_BYTES) return err({ reason: MUX_TOO_LARGE });

	const muxed = await muxer.mux(await videoFile.close(), await audioFile.close());
	if (!muxed.ok) return err({ reason: MUX_FAILED });

	const merged = await openFile();
	try {
		await merged.sink.write(muxed.value);
	} catch {
		return err({ reason: WRITE_FAILED });
	}

	return ok({ file: merged });
}

import type {
	DetectedMedia,
	DownloadRequest,
	DownloadTask,
	MediaElementCandidate,
	SabrCapture,
} from './types';
import { isHttpUrl } from './utils';

/**
 * コンテキスト間通信の単一の窓口。
 *
 * 実行コンテキストは別バンドルであり直接 import できない。
 * やり取りはすべてここで定義した判別可能ユニオンを経由する。
 *
 * **受信側は必ずパースしてから使うこと。** Content Script はページと同じ
 * プロセスで動くため、その内容を信用してはならない（要件定義 12 章）。
 */

export type ContentToBackground =
	| {
			kind: 'media-elements-detected';
			candidates: MediaElementCandidate[];
	  }
	/**
	 * ページのプレイヤーが送った配信リクエストの雛形（UMP / SABR）。
	 *
	 * ページと同じ世界で動くフックが拾った値であり、**中身はページが
	 * 差し替えられる**。宛先の検証は Background 側で行う。
	 */
	| {
			kind: 'sabr-request-captured';
			url: string;
			/** リクエスト本文（base64） */
			body: string;
	  };

/** Background から Content Script への指示。 */
export type BackgroundToContent = {
	kind: 'rescan';
};

/** Popup から Background への要求。Port 経由で送る。 */
export type PopupToBackground =
	| { kind: 'rescan' }
	| { kind: 'start-download'; request: DownloadRequest }
	| { kind: 'cancel-download'; taskId: string }
	| { kind: 'retry-download'; taskId: string };

/**
 * Background から Popup への通知。
 *
 * Popup は状態を所有しない。これを購読して描画するだけにする。
 */
export type BackgroundToPopup =
	| {
			kind: 'media-list';
			media: DetectedMedia[];
			/** ブロックリスト対象サイトのため機能を無効化しているか */
			blocked: boolean;
	  }
	| {
			kind: 'download-updated';
			/** 当該タブのダウンロードタスク全件。差分ではなく毎回すべて送る */
			tasks: DownloadTask[];
	  };

/**
 * Background から Offscreen Document への指示。
 *
 * セグメント取得と Blob 生成は Offscreen でしか行えない（要件定義 2.6）。
 */
export type BackgroundToOffscreen =
	| {
			kind: 'assemble';
			taskId: string;
			/** HLS の Media Playlist、または DASH の MPD の絶対 URL */
			manifestUrl: string;
			/** HLS の分離音声 Media Playlist の絶対 URL */
			audioManifestUrl?: string;
			format: 'hls' | 'dash';
			/** DASH で保存する Representation の id */
			representationId?: string;
			/** 合計サイズの上限（バイト） */
			maxBytes: number;
			/**
			 * プライベートネットワーク宛のセグメントを許すか。
			 * 検出元のメディア URL 自体がプライベートな場合にのみ真になる
			 */
			allowPrivateHosts: boolean;
	  }
	/**
	 * UMP（SABR）の取得。
	 *
	 * マニフェストが無く、取得の続きは雛形の本文で求める形になるため
	 * 依頼の形が違う（`processor/ump-download.ts`）。
	 */
	| {
			kind: 'assemble-ump';
			taskId: string;
			capture: SabrCapture;
			/** 合計サイズの上限（バイト） */
			maxBytes: number;
	  }
	| { kind: 'cancel-assembly'; taskId: string }
	| { kind: 'release-object-url'; objectUrl: string };

/** Offscreen Document から Background への通知。 */
export type OffscreenToBackground =
	| {
			kind: 'assembly-progress';
			taskId: string;
			/** 取得済みのセグメント数 */
			completed: number;
			/** セグメントの総数 */
			total: number;
			bytes: number;
	  }
	| {
			kind: 'assembly-done';
			taskId: string;
			objectUrl: string;
			bytes: number;
			/** 出来上がったファイルのコンテナ。保存名の拡張子を合わせるために使う */
			container: 'ts' | 'mp4';
	  }
	/** 理由はユーザーへ出せる文言にしてから送る */
	| { kind: 'assembly-failed'; taskId: string; reason: string };

/** Popup が Background へ張る Port の名前。 */
export const POPUP_PORT_NAME = 'popup';

/** 1 メッセージで受け付ける有効な候補数の上限。異常なページからの大量送信を防ぐ。 */
const MAX_CANDIDATES = 500;
/** 検証のために走査する要素数の上限。巨大な配列を渡された場合の負荷を抑える。 */
const MAX_SCANNED_CANDIDATES = 5_000;
const MAX_URL_LENGTH = 4_096;
/** ID 類の長さ上限。dedupeKey を含む mediaId は URL 相当の長さになる。 */
const MAX_ID_LENGTH = 4_096;
const MAX_TITLE_LENGTH = 200;
/**
 * SABR の雛形として受け付ける URL の長さ上限。
 *
 * 署名や再生セッションが載るため通常のメディア URL より長い。
 */
const MAX_SABR_URL_LENGTH = 8_192;
/** 雛形の本文（base64）の長さ上限。実測では数 KB で、桁を弾くための値。 */
const MAX_SABR_BODY_LENGTH = 256 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOptionalPositiveNumber(value: unknown): number | undefined {
	if (typeof value !== 'number') return undefined;
	if (!Number.isFinite(value) || value <= 0) return undefined;
	return value;
}

function parseCandidate(value: unknown): MediaElementCandidate | undefined {
	if (!isRecord(value)) return undefined;

	const { sourceUrl, detectedBy, title } = value;

	if (typeof sourceUrl !== 'string') return undefined;
	if (sourceUrl.length === 0 || sourceUrl.length > MAX_URL_LENGTH) return undefined;
	if (detectedBy !== 'video-element' && detectedBy !== 'audio-element') return undefined;

	const duration = parseOptionalPositiveNumber(value.duration);
	const width = parseOptionalPositiveNumber(value.width);
	const height = parseOptionalPositiveNumber(value.height);

	return {
		sourceUrl,
		detectedBy,
		...(duration !== undefined && { duration }),
		...(width !== undefined && { width }),
		...(height !== undefined && { height }),
		...(typeof title === 'string' &&
			title.length > 0 && { title: title.slice(0, MAX_TITLE_LENGTH) }),
	};
}

/**
 * Content Script から届いたメッセージを検証する。
 *
 * 形が合わないものは `undefined` を返して破棄する。
 */
export function parseContentMessage(raw: unknown): ContentToBackground | undefined {
	if (!isRecord(raw)) return undefined;
	if (raw.kind === 'media-elements-detected') return parseElementsMessage(raw);
	if (raw.kind === 'sabr-request-captured') return parseSabrCaptureMessage(raw);
	return undefined;
}

/**
 * 一部の候補だけが不正な場合は、その候補のみ落として残りを通す。
 */
function parseElementsMessage(raw: Record<string, unknown>): ContentToBackground | undefined {
	if (!Array.isArray(raw.candidates)) return undefined;

	// 「先頭 N 件を取ってから絞る」と、無効な候補が前に並ぶだけで有効な候補が
	// 押し出される。有効なものを N 件集めた時点で打ち切る形にする。
	// 走査自体も上限で止め、巨大な配列を渡された場合の負荷を抑える。
	const candidates: MediaElementCandidate[] = [];
	for (const entry of raw.candidates.slice(0, MAX_SCANNED_CANDIDATES)) {
		const candidate = parseCandidate(entry);
		if (!candidate) continue;
		candidates.push(candidate);
		if (candidates.length >= MAX_CANDIDATES) break;
	}

	if (candidates.length === 0) return undefined;

	return { kind: 'media-elements-detected', candidates };
}

/**
 * 配信リクエストの雛形を検証する。
 *
 * ここでは**形だけ**を見る。宛先が配信元かどうかは `media/ump/endpoint.ts`
 * が判定し、Background が取り込む直前に通す。
 */
function parseSabrCaptureMessage(raw: Record<string, unknown>): ContentToBackground | undefined {
	const { url, body } = raw;

	if (typeof url !== 'string' || url.length === 0 || url.length > MAX_SABR_URL_LENGTH) {
		return undefined;
	}
	if (!isHttpUrl(url)) return undefined;
	if (typeof body !== 'string' || body.length === 0 || body.length > MAX_SABR_BODY_LENGTH) {
		return undefined;
	}

	return { kind: 'sabr-request-captured', url, body };
}

function parseId(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	if (value.length === 0 || value.length > MAX_ID_LENGTH) return undefined;
	return value;
}

/**
 * 省略可能な識別子。**値があるのに不正なら、要求ごと捨てる。**
 *
 * 黙って未指定として扱うと「既定の対象で保存する」ことになる。HLS では
 * 既定の対象が Master Playlist なので、動画のつもりでプレイリストを
 * 保存してしまう。選べなかったことは、通してから失敗させるより
 * 受け取らない方がよい。
 */
function parseOptionalId(value: unknown): { ok: true; value?: string } | { ok: false } {
	if (value === undefined) return { ok: true };

	const parsed = parseId(value);
	return parsed === undefined ? { ok: false } : { ok: true, value: parsed };
}

/**
 * Popup から届いたメッセージを検証する。
 *
 * Port の送信元は接続時に検証済みだが、形の検証はここで行う。
 * 受け取り側で `kind` だけを見て中身を信じると、将来メッセージが増えたときに
 * 未定義の値がそのまま処理へ流れる。
 */
export function parsePopupMessage(raw: unknown): PopupToBackground | undefined {
	if (!isRecord(raw)) return undefined;

	if (raw.kind === 'rescan') return { kind: 'rescan' };

	if (raw.kind === 'start-download') {
		if (!isRecord(raw.request)) return undefined;

		const mediaId = parseId(raw.request.mediaId);
		if (mediaId === undefined) return undefined;

		const variantKey = parseOptionalId(raw.request.variantKey);
		if (!variantKey.ok) return undefined;

		const audioVariantKey = parseOptionalId(raw.request.audioVariantKey);
		if (!audioVariantKey.ok) return undefined;

		return {
			kind: 'start-download',
			request: {
				mediaId,
				...(variantKey.value !== undefined && { variantKey: variantKey.value }),
				...(audioVariantKey.value !== undefined && { audioVariantKey: audioVariantKey.value }),
			},
		};
	}

	if (raw.kind === 'cancel-download' || raw.kind === 'retry-download') {
		const taskId = parseId(raw.taskId);
		if (taskId === undefined) return undefined;
		return { kind: raw.kind, taskId };
	}

	return undefined;
}

function parseCount(value: unknown): number | undefined {
	if (typeof value !== 'number') return undefined;
	if (!Number.isFinite(value) || value < 0) return undefined;
	return value;
}

/**
 * Offscreen Document から届いたメッセージを検証する。
 *
 * 送信元は Background 側で検証済みだが、形が合わない値をそのまま
 * タスクの状態へ反映しない。進捗やサイズは表示と判定に使う。
 */
export function parseOffscreenMessage(raw: unknown): OffscreenToBackground | undefined {
	if (!isRecord(raw)) return undefined;

	const taskId = parseId(raw.taskId);
	if (taskId === undefined) return undefined;

	if (raw.kind === 'assembly-progress') {
		const completed = parseCount(raw.completed);
		const total = parseCount(raw.total);
		const bytes = parseCount(raw.bytes);
		if (completed === undefined || total === undefined || bytes === undefined) return undefined;

		return { kind: 'assembly-progress', taskId, completed, total, bytes };
	}

	if (raw.kind === 'assembly-done') {
		const objectUrl = parseId(raw.objectUrl);
		const bytes = parseCount(raw.bytes);
		if (objectUrl === undefined || bytes === undefined) return undefined;

		// 組み立て結果は必ずオブジェクト URL。そのまま chrome.downloads へ渡すため、
		// 信頼境界で形を確かめておく
		if (!objectUrl.startsWith('blob:')) return undefined;

		// 拡張子の決定に使う。知らない値を通すと保存名が壊れる
		if (raw.container !== 'ts' && raw.container !== 'mp4') return undefined;

		return { kind: 'assembly-done', taskId, objectUrl, bytes, container: raw.container };
	}

	if (raw.kind === 'assembly-failed') {
		const reason = parseId(raw.reason);
		if (reason === undefined) return undefined;

		return { kind: 'assembly-failed', taskId, reason };
	}

	return undefined;
}

/**
 * 配信リクエストの雛形を検証する。
 *
 * **宛先の妥当性はここでは見ない**（`shared` は `media/` へ依存できないため）。
 * 配信元かどうかは取得の直前に Offscreen 側で確かめる。
 */
function parseSabrCapture(value: unknown): SabrCapture | undefined {
	if (!isRecord(value)) return undefined;

	const { url, body, capturedAt } = value;
	if (typeof url !== 'string' || url.length === 0 || url.length > MAX_SABR_URL_LENGTH) {
		return undefined;
	}
	if (!isHttpUrl(url)) return undefined;
	if (typeof body !== 'string' || body.length === 0 || body.length > MAX_SABR_BODY_LENGTH) {
		return undefined;
	}
	if (typeof capturedAt !== 'number' || !Number.isFinite(capturedAt)) return undefined;

	return { url, body, capturedAt };
}

/** Background から届いた指示を検証する（Offscreen 側の受け口）。 */
export function parseAssemblyCommand(raw: unknown): BackgroundToOffscreen | undefined {
	if (!isRecord(raw)) return undefined;

	if (raw.kind === 'assemble') {
		const taskId = parseId(raw.taskId);
		const manifestUrl = parseId(raw.manifestUrl);
		const maxBytes = parseCount(raw.maxBytes);
		if (taskId === undefined || manifestUrl === undefined || maxBytes === undefined) {
			return undefined;
		}
		if (!isHttpUrl(manifestUrl)) return undefined;
		if (raw.format !== 'hls' && raw.format !== 'dash') return undefined;

		// **指定があるのに読めない値なら受け取らない。** 未指定として扱うと
		// 既定の Representation で保存してしまう
		let representationId: string | undefined;
		if (raw.representationId !== undefined) {
			representationId = parseId(raw.representationId);
			if (representationId === undefined) return undefined;
		}

		let audioManifestUrl: string | undefined;
		if (raw.audioManifestUrl !== undefined) {
			audioManifestUrl = parseId(raw.audioManifestUrl);
			if (audioManifestUrl === undefined || !isHttpUrl(audioManifestUrl)) return undefined;
		}

		return {
			kind: 'assemble',
			taskId,
			manifestUrl,
			...(audioManifestUrl !== undefined && { audioManifestUrl }),
			format: raw.format,
			...(representationId !== undefined && { representationId }),
			maxBytes,
			allowPrivateHosts: raw.allowPrivateHosts === true,
		};
	}

	if (raw.kind === 'assemble-ump') {
		const taskId = parseId(raw.taskId);
		const maxBytes = parseCount(raw.maxBytes);
		const capture = parseSabrCapture(raw.capture);
		if (taskId === undefined || maxBytes === undefined || capture === undefined) return undefined;

		return { kind: 'assemble-ump', taskId, capture, maxBytes };
	}

	if (raw.kind === 'cancel-assembly') {
		const taskId = parseId(raw.taskId);
		return taskId === undefined ? undefined : { kind: 'cancel-assembly', taskId };
	}

	if (raw.kind === 'release-object-url') {
		const objectUrl = parseId(raw.objectUrl);
		return objectUrl === undefined ? undefined : { kind: 'release-object-url', objectUrl };
	}

	return undefined;
}

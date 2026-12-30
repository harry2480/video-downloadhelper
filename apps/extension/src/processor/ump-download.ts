import { isSabrEndpointUrl, withRequestNumber } from '../media/ump/endpoint';
import { classifyUmpFormat, type UmpFormatKind } from '../media/ump/format-kind';
import {
	decodeFormatInitialization,
	decodeMediaHeader,
	decodeSabrRedirect,
	readHeaderId,
	type UmpFormatId,
	type UmpMediaHeader,
} from '../media/ump/messages';
import { parseUmpParts, UMP_PART } from '../media/ump/parts';
import type { ProtoDecodeError } from '../media/ump/protobuf';
import { buildSabrRequestBody, type SabrBufferedRange } from '../media/ump/sabr-request';
import { err, ok, type Result } from '../shared/utils';

/**
 * UMP（SABR）配信の取得制御。
 *
 * HLS / DASH と違い、**取得する単位の一覧が事前に手に入らない**。
 * 「どこまで持っているか」を送ると、続きが返ってくる形の対話になる。
 * ここはその対話の状態だけを持ち、通信は実行コンテキスト層が行う。
 *
 * 守っていること:
 * - 同じセグメントを二度書かない（取り直しで重複して届く）
 * - 終わりを確認できないまま完了にしない（途中までのファイルを作らない）
 * - 進まなくなったら止める（同じ要求を投げ続けない）
 */

/** 同時に扱う系統の上限。映像・音声で 2 つ。字幕等が混ざっても余裕を見て 4 つ。 */
const MAX_FORMATS = 4;

/**
 * 何も返らない応答が続いたら諦める回数。
 *
 * 転送先の変更（SABR_REDIRECT）だけを返す応答があるため、1 回では切らない。
 */
const MAX_EMPTY_RESPONSES = 2;

/** 完了とみなす再生位置のずれ（ミリ秒）。最後のセグメントは端数で少し足りない。 */
const DURATION_TOLERANCE_MS = 1_000;

export type UmpSessionError =
	/** UMP として読めない応答 */
	| { type: 'invalid-response' }
	/** 配信元以外への転送を指示された */
	| { type: 'blocked-redirect' }
	/** 配信側がエラーを返した */
	| { type: 'sabr-error' }
	/** 圧縮されたセグメント。展開に対応していない */
	| { type: 'compressed' }
	/** 系統が多すぎる */
	| { type: 'too-many-formats' }
	/** 最後まで受け取れたことを確認できなかった */
	| { type: 'incomplete' }
	/** 合計が上限を超えた */
	| { type: 'too-large'; limitBytes: number };

/** 書き出す 1 単位。どの系統のファイルへ追記するかを添える。UmpSession からのみ参照する */
type UmpWrite = {
	formatKey: string;
	bytes: Uint8Array<ArrayBuffer>;
};

/** 1 応答ぶんの結果。UmpSession からのみ参照する */
type UmpResponseOutcome = {
	/** 元の順に書き出す。並べ替えないこと */
	writes: UmpWrite[];
	/** すべての系統を最後まで受け取れたか */
	complete: boolean;
};

export type UmpFormatSummary = {
	key: string;
	itag: number;
	kind: UmpFormatKind;
	receivedBytes: number;
};

export type UmpSession = {
	/** 次に送るリクエスト。取得済みの範囲を申告して続きを求める */
	nextRequest: () => Result<{ url: string; body: Uint8Array<ArrayBuffer> }, ProtoDecodeError>;
	handleResponse: (bytes: Uint8Array<ArrayBuffer>) => Result<UmpResponseOutcome, UmpSessionError>;
	formats: () => UmpFormatSummary[];
	receivedBytes: () => number;
	/** 進捗（ミリ秒）。総量が分からないうちは total が 0 */
	progress: () => { completed: number; total: number };
};

type FormatState = {
	key: string;
	format: UmpFormatId;
	kind: UmpFormatKind;
	receivedBytes: number;
	/** 次に受け入れるセグメント番号。これより前は取得済み */
	nextSequenceNumber: number;
	/** 受け取り済みの再生位置（ミリ秒） */
	endMs: number;
	wroteInit: boolean;
	endSegmentNumber?: number;
	durationMs?: number;
};

function formatKeyOf(format: UmpFormatId): string {
	return `${format.itag}:${format.lastModified ?? ''}:${format.xtags ?? ''}`;
}

export function createUmpSession(options: {
	/** 雛形の取得先。転送指示で差し替わる */
	url: string;
	/** ページのプレイヤーが送った本文 */
	template: Uint8Array<ArrayBuffer>;
	/** 合計サイズの上限（バイト） */
	maxBytes: number;
}): UmpSession {
	const states = new Map<string, FormatState>();
	let url = options.url;
	let requestNumber = 0;
	let totalBytes = 0;
	let emptyResponses = 0;

	function state(format: UmpFormatId): FormatState | undefined {
		const key = formatKeyOf(format);
		const existing = states.get(key);
		if (existing !== undefined) return existing;

		if (states.size >= MAX_FORMATS) return undefined;

		const created: FormatState = {
			key,
			format,
			kind: classifyUmpFormat({ itag: format.itag }),
			receivedBytes: 0,
			// セグメント番号は 1 始まり。0 は初期化セグメントに使われる
			nextSequenceNumber: 0,
			endMs: 0,
			wroteInit: false,
		};
		states.set(key, created);
		return created;
	}

	/** 終わりが分かっていて、そこまで受け取れたか。分からなければ undefined。 */
	function isComplete(target: FormatState): boolean | undefined {
		if (target.endSegmentNumber !== undefined) {
			return target.nextSequenceNumber > target.endSegmentNumber;
		}
		if (target.durationMs !== undefined) {
			return target.endMs + DURATION_TOLERANCE_MS >= target.durationMs;
		}
		return undefined;
	}

	/**
	 * このヘッダーのデータを書き出してよいか。
	 *
	 * **取り直しで同じセグメントが届く。** 番号で弾かないと同じ内容を
	 * 二度連結し、再生できないファイルになる。
	 */
	function accept(target: FormatState, header: UmpMediaHeader): boolean {
		if (header.isInitSegment) {
			if (target.wroteInit) return false;
			target.wroteInit = true;
			return true;
		}

		const sequence = header.sequenceNumber;
		if (sequence === undefined) return true;
		if (sequence < target.nextSequenceNumber) return false;

		target.nextSequenceNumber = sequence + 1;
		if (header.startMs !== undefined && header.durationMs !== undefined) {
			target.endMs = Math.max(target.endMs, header.startMs + header.durationMs);
		}
		return true;
	}

	return {
		nextRequest() {
			requestNumber += 1;

			const ranges: SabrBufferedRange[] = [];
			for (const target of states.values()) {
				if (target.nextSequenceNumber <= 0) continue;
				ranges.push({
					format: target.format,
					durationMs: target.endMs,
					endSegmentIndex: target.nextSequenceNumber - 1,
				});
			}

			const body = buildSabrRequestBody(options.template, ranges);
			if (!body.ok) return body;

			return ok({ url: withRequestNumber(url, requestNumber), body: body.value });
		},

		handleResponse(bytes) {
			const parsed = parseUmpParts(bytes);
			if (!parsed.ok) return err({ type: 'invalid-response' });

			/** この応答の中でのヘッダー ID の対応。ID は応答ごとに振り直される */
			const accepted = new Map<number, FormatState | undefined>();
			const writes: UmpWrite[] = [];
			/** 転送指示だけが返る応答がある。進んでいないことにしない */
			let redirected = false;

			for (const part of parsed.value) {
				if (part.type === UMP_PART.sabrError) return err({ type: 'sabr-error' });

				if (part.type === UMP_PART.sabrRedirect) {
					const redirect = decodeSabrRedirect(part.data);
					if (redirect === undefined || !isSabrEndpointUrl(redirect)) {
						return err({ type: 'blocked-redirect' });
					}
					url = redirect;
					redirected = true;
					continue;
				}

				if (part.type === UMP_PART.formatInitialization) {
					const metadata = decodeFormatInitialization(part.data);
					if (metadata?.format === undefined) continue;

					const target = state(metadata.format);
					if (target === undefined) return err({ type: 'too-many-formats' });

					if (metadata.endSegmentNumber !== undefined) {
						target.endSegmentNumber = metadata.endSegmentNumber;
					}
					if (metadata.durationMs !== undefined) target.durationMs = metadata.durationMs;
					if (metadata.mimeType !== undefined) {
						target.kind = classifyUmpFormat({
							itag: metadata.format.itag,
							mimeType: metadata.mimeType,
						});
					}
					continue;
				}

				if (part.type === UMP_PART.mediaHeader) {
					const header = decodeMediaHeader(part.data);
					if (header === undefined) return err({ type: 'invalid-response' });

					// 展開できないものを平文のつもりで連結しない
					if (header.compressionAlgorithm !== undefined && header.compressionAlgorithm !== 0) {
						return err({ type: 'compressed' });
					}

					if (header.format === undefined) {
						accepted.set(header.headerId, undefined);
						continue;
					}

					const target = state(header.format);
					if (target === undefined) return err({ type: 'too-many-formats' });

					accepted.set(header.headerId, accept(target, header) ? target : undefined);
					continue;
				}

				if (part.type !== UMP_PART.media) continue;

				const media = readHeaderId(part.data);
				if (media === undefined) return err({ type: 'invalid-response' });

				const target = accepted.get(media.headerId);
				if (target === undefined || media.payload.length === 0) continue;

				target.receivedBytes += media.payload.length;
				totalBytes += media.payload.length;
				if (totalBytes > options.maxBytes) {
					return err({ type: 'too-large', limitBytes: options.maxBytes });
				}

				writes.push({ formatKey: target.key, bytes: media.payload });
			}

			const complete =
				states.size > 0 && [...states.values()].every((target) => isComplete(target) === true);

			if (writes.length === 0 && !complete && !redirected) {
				emptyResponses += 1;
				// 同じ要求を投げ続けない。終わりを確認できないまま完了にもしない
				if (emptyResponses >= MAX_EMPTY_RESPONSES) return err({ type: 'incomplete' });
			} else {
				emptyResponses = 0;
			}

			return ok({ writes, complete });
		},

		formats() {
			return [...states.values()].map((target) => ({
				key: target.key,
				itag: target.format.itag,
				kind: target.kind,
				receivedBytes: target.receivedBytes,
			}));
		},

		receivedBytes() {
			return totalBytes;
		},

		progress() {
			const targets = [...states.values()];
			const known = targets.filter((target) => target.durationMs !== undefined);
			if (known.length === 0) return { completed: 0, total: 0 };

			// 一番遅れている系統に合わせる。片方だけ進んでも保存は終わらない
			return {
				completed: Math.min(...known.map((target) => target.endMs)),
				total: Math.min(...known.map((target) => target.durationMs ?? 0)),
			};
		},
	};
}

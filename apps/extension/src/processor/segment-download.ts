import { AES_BLOCK_BYTES } from '../media/hls/decryption';
import type { DecryptorPort } from '../shared/ports/decryptor.port';
import type { SegmentFetcherPort, SegmentFetchFailure } from '../shared/ports/segment-fetcher.port';
import type { SegmentSinkPort } from '../shared/ports/segment-sink.port';
import { err, ok, type Result } from '../shared/utils';
import type { PlannedSegment } from './download-plan';

/**
 * セグメントの取得制御（要件定義 2.6 の並列取得制御）。
 *
 * 副作用は Port の実装が持ち、ここは「何本まで同時に取るか」「どこで諦めるか」
 * 「どの順に並べるか」だけを決める。純粋なので Node.js 上で検証できる。
 *
 * **取得したバイト列は抱えない。** 順番が来たものから `SegmentSinkPort` へ
 * 渡し、参照を捨てる。全体を配列に持つと、ファイルの大きさがそのまま
 * メモリの上限になる。
 */

/**
 * 同時接続数の既定値。
 *
 * 増やすほど速いが、配信側から見ると短時間の大量アクセスになる。
 * HTTP/1.1 ではブラウザ側がホストあたり 6 本で頭打ちになるため、
 * それを超える分は HTTP/2 の配信でのみ効く。
 */
const DEFAULT_CONCURRENCY = 12;

/**
 * 順番待ちで抱える本数の上限（同時接続数の何倍か）。
 *
 * 取得は並行、書き出しは順番どおり。先の番号が遅れている間、後ろの番号は
 * 書き出せずに溜まる。**ここを閉じないと結局すべてがメモリに載る。**
 * 上限に達したワーカーは、次の番号を取りに行かずに書き出しを待つ。
 */
const PENDING_WINDOW_FACTOR = 2;

export type SegmentDownloadError =
	/** 取得に失敗した。何本目かを添える */
	| { type: 'fetch-failed'; index: number; failure: SegmentFetchFailure }
	/** 鍵を取得できなかった */
	| { type: 'key-failed'; index: number; failure: SegmentFetchFailure }
	/** 鍵は取れたが復号できなかった */
	| { type: 'decrypt-failed'; index: number }
	/** 合計が上限を超えた */
	| { type: 'too-large'; limitBytes: number }
	/** 書き出しに失敗した。保存先の容量不足など */
	| { type: 'write-failed'; index: number }
	/** ユーザーによる中止 */
	| { type: 'cancelled' };

type SegmentDownloadOptions = {
	segments: readonly PlannedSegment[];
	fetcher: SegmentFetcherPort;
	/** 取得した順（元の並び）に書き出す先 */
	sink: SegmentSinkPort;
	/** AES-128 の復号。暗号化されたセグメントが 1 本でもあれば必要 */
	decryptor?: DecryptorPort;
	/**
	 * 合計サイズの上限（バイト）。
	 *
	 * **省略したら上限なし。** 逐次書き込みできる保存先では、ディスクの
	 * 空きだけが上限になる。全体をメモリに載せる保存先でだけ指定する。
	 */
	maxBytes?: number;
	concurrency?: number;
	/** 書き出し済みの本数と累計バイト数。UI の進捗に使う */
	onProgress?: (completed: number, bytes: number) => void;
	/** 中止されたか。1 本ごとに確認する */
	isCancelled?: () => boolean;
};

/**
 * セグメントを取得し、**元の順に** sink へ書き出す。
 *
 * 同時接続数を絞りつつ、書き出しは必ず配列の添字どおりに行う。
 * 連結してひとつの動画にするため、順序が狂うと再生できないファイルになる。
 *
 * 暗号化されたセグメントは、鍵を取得して復号してから書き出す。
 * **鍵は URL ごとに 1 回だけ取る。** セグメント本数ぶん取りに行くと、
 * 配信側から見て不自然な量になるうえ、単純に遅い。
 */
export async function downloadSegments(
	options: SegmentDownloadOptions,
): Promise<Result<{ bytes: number }, SegmentDownloadError>> {
	const { segments, fetcher, sink, decryptor, maxBytes, onProgress, isCancelled } = options;
	const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
	const windowSize = concurrency * PENDING_WINDOW_FACTOR;

	/** 取得は済んだが、前の番号がまだ書き出せていないもの。 */
	const pending = new Map<number, Uint8Array<ArrayBuffer>>();
	/** 次に書き出す番号。ここより前はすべて sink へ渡し終えている */
	let nextToWrite = 0;
	let totalBytes = 0;
	let failure: SegmentDownloadError | undefined;
	let next = 0;
	let writing = false;

	/**
	 * 順番待ちが掃けたことを待つための合図。
	 *
	 * 書き出しが 1 本進むごとに現在の Promise を解決し、次の周回用に張り直す。
	 */
	let signalDrain!: () => void;
	let drained = new Promise<void>((resolve) => {
		signalDrain = resolve;
	});
	function releaseWaiters(): void {
		signalDrain();
		drained = new Promise<void>((resolve) => {
			signalDrain = resolve;
		});
	}

	/**
	 * 書き出せるところまで書き出す。
	 *
	 * **同時に走らせない。** 走っている間に届いたぶんは、その周回が拾う
	 * （`pending` を毎回読み直すため）。抜ける判断と `writing` を戻す間に
	 * await を挟まないので、取りこぼしは起きない。
	 */
	async function drain(): Promise<void> {
		if (writing) return;
		writing = true;
		try {
			for (;;) {
				if (failure !== undefined) return;

				const bytes = pending.get(nextToWrite);
				if (bytes === undefined) return;
				pending.delete(nextToWrite);

				try {
					await sink.write(bytes);
				} catch {
					failure ??= { type: 'write-failed', index: nextToWrite };
					return;
				}

				nextToWrite += 1;
				totalBytes += bytes.byteLength;

				if (maxBytes !== undefined && totalBytes > maxBytes) {
					failure ??= { type: 'too-large', limitBytes: maxBytes };
					return;
				}

				onProgress?.(nextToWrite, totalBytes);
				releaseWaiters();
			}
		} finally {
			writing = false;
			// 待っているワーカーを取り残さない。失敗で降りた場合も起こす
			releaseWaiters();
		}
	}

	/**
	 * 鍵の取得。同じ URL への同時要求は 1 本にまとめる。
	 *
	 * Promise をそのまま覚えることで、複数のワーカーが同時に同じ鍵を
	 * 要求しても取得は 1 回で済む。
	 */
	const keys = new Map<string, Promise<Result<Uint8Array<ArrayBuffer>, SegmentFetchFailure>>>();
	function fetchKey(url: string): Promise<Result<Uint8Array<ArrayBuffer>, SegmentFetchFailure>> {
		const pendingKey = keys.get(url);
		if (pendingKey !== undefined) return pendingKey;

		// AES-128 の鍵は 16 バイトと決まっている。読み切ってから長さを見ると、
		// 巨大な応答を返す鍵 URL でメモリを食い潰される
		const request = fetcher.fetchBytes(url, { maxBytes: AES_BLOCK_BYTES });
		keys.set(url, request);
		return request;
	}

	async function resolveBytes(
		segment: PlannedSegment,
		index: number,
	): Promise<Result<Uint8Array<ArrayBuffer>, SegmentDownloadError>> {
		const fetched = await fetcher.fetchBytes(segment.url, {
			...(segment.byteRange !== undefined && {
				range: { offset: segment.byteRange.offset, length: segment.byteRange.length },
			}),
			...(segment.maxBytes !== undefined && { maxBytes: segment.maxBytes }),
		});
		if (!fetched.ok) return err({ type: 'fetch-failed', index, failure: fetched.error });

		if (segment.decryption === undefined) return ok(fetched.value);

		// 復号できない状態で平文として返さない。暗号文をそのまま保存してしまう
		if (decryptor === undefined) return err({ type: 'decrypt-failed', index });

		const key = await fetchKey(segment.decryption.keyUrl);
		if (!key.ok) return err({ type: 'key-failed', index, failure: key.error });
		if (key.value.byteLength !== AES_BLOCK_BYTES) return err({ type: 'decrypt-failed', index });

		const decrypted = await decryptor.decryptAesCbc(
			fetched.value,
			key.value,
			segment.decryption.iv,
		);
		if (!decrypted.ok) return err({ type: 'decrypt-failed', index });

		return ok(decrypted.value);
	}

	async function worker(): Promise<void> {
		for (;;) {
			if (isCancelled?.() === true) {
				failure ??= { type: 'cancelled' };
				return;
			}
			if (failure !== undefined) return;

			// 順番待ちが溜まっているうちは新しく取りに行かない。
			// 待っている間に書き出しが進めば起こされる
			if (pending.size >= windowSize) {
				await drained;
				continue;
			}

			const index = next++;
			const segment = segments[index];
			if (segment === undefined) return;

			const resolved = await resolveBytes(segment, index);

			// 待っている間に他のワーカーが失敗していることがある。
			// ここで降りないと、失敗が確定した後も取り続けてしまう
			if (failure !== undefined) return;

			if (!resolved.ok) {
				failure = resolved.error;
				// 書き出し待ちのワーカーを取り残さない
				releaseWaiters();
				return;
			}

			pending.set(index, resolved.value);
			await drain();
		}
	}

	await Promise.all(Array.from({ length: Math.min(concurrency, segments.length) }, worker));

	// 1 本でも失敗したら全体を失敗にする。穴の空いたファイルを作らない
	if (failure !== undefined) return err(failure);

	return ok({ bytes: totalBytes });
}

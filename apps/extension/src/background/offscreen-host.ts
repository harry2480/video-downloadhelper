import type { BackgroundToOffscreen } from '../shared/messages';
import type { AssemblerPort } from '../shared/ports/assembler.port';

/**
 * Offscreen Document の生成と、そこへの依頼（要件定義 2.6）。
 *
 * **Offscreen Document は 1 つしか作れない。** 生成の要求が重なると
 * 2 つ目で例外になるため、生成は直列化して使い回す。
 *
 * 生成した Document は閉じない。組み立て結果のオブジェクト URL は
 * この Document に属し、閉じると `chrome.downloads` が読む前に失効するため。
 */

const OFFSCREEN_PATH = 'src/offscreen/index.html';
const JUSTIFICATION = '動画を取得・結合して保存用の Blob を作るため';

/**
 * 生成直後は受け手のスクリプトがまだ動いていないことがある。
 *
 * `createDocument` の解決はドキュメントの生成までで、中のスクリプトが
 * リスナーを登録し終えたことまでは保証しない。冷えた状態からの起動に
 * 間に合うよう、間隔を伸ばしながら 1 秒以上待つ。
 */
const SEND_RETRIES = 5;
const RETRY_INTERVAL_MS = 80;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type OffscreenHost = AssemblerPort & {
	/** 組み立て済みのファイルを、名前を付けて保存させる（`download.adapter.ts` が使う） */
	save: (objectUrl: string, filename: string) => Promise<void>;
};

export function createOffscreenHost(): OffscreenHost {
	let creating: Promise<void> | undefined;

	async function ensureDocument(): Promise<void> {
		if (await chrome.offscreen.hasDocument()) return;

		// 同時に呼ばれても生成は 1 回にする
		creating ??= chrome.offscreen
			.createDocument({
				url: OFFSCREEN_PATH,
				reasons: [chrome.offscreen.Reason.BLOBS],
				justification: JUSTIFICATION,
			})
			.finally(() => {
				creating = undefined;
			});

		try {
			await creating;
		} catch {
			// 別の呼び出しが先に作り終えていた場合に投げる。存在すれば成功として扱う
			if (!(await chrome.offscreen.hasDocument())) {
				throw new Error('Offscreen Document を作成できませんでした');
			}
		}
	}

	async function send(message: BackgroundToOffscreen): Promise<void> {
		for (let attempt = 1; ; attempt += 1) {
			try {
				await chrome.runtime.sendMessage(message);
				return;
			} catch (error) {
				// 生成直後はリスナー登録前で「受け手が居ない」になる
				if (attempt >= SEND_RETRIES) throw error;
				// 待つほど当たりやすくなる。合計で 1 秒強
				await wait(RETRY_INTERVAL_MS * 2 ** (attempt - 1));
			}
		}
	}

	/**
	 * Document があるときだけ送る。
	 *
	 * 中止や解放のために Document を作り直すと、閉じない設計と相まって
	 * 用のない Document が残り続ける。
	 */
	async function sendIfPresent(message: BackgroundToOffscreen): Promise<void> {
		if (!(await chrome.offscreen.hasDocument())) return;
		await send(message);
	}

	return {
		async start(job) {
			await ensureDocument();
			await send({
				kind: 'assemble',
				taskId: job.taskId,
				manifestUrl: job.manifestUrl,
				...(job.audioManifestUrl !== undefined && { audioManifestUrl: job.audioManifestUrl }),
				format: job.format,
				...(job.representationId !== undefined && { representationId: job.representationId }),
				maxBytes: job.maxBytes,
				allowPrivateHosts: job.allowPrivateHosts,
				...(job.observedReferrer !== undefined && { observedReferrer: job.observedReferrer }),
			});
		},

		async save(objectUrl, filename) {
			// URL は発行した Document に属する。無ければ作り直しても保存できない
			await send({ kind: 'save-object-url', objectUrl, filename });
		},

		isRunning: () => chrome.offscreen.hasDocument(),

		async cancel(taskId) {
			try {
				await sendIfPresent({ kind: 'cancel-assembly', taskId });
			} catch {
				// 受け手が落ちている場合。組み立ても道連れで終わっている
			}
		},

		async release(objectUrl) {
			try {
				await sendIfPresent({ kind: 'release-object-url', objectUrl });
			} catch {
				// 受け手が落ちている場合。オブジェクト URL も一緒に失効している
			}
		},
	};
}

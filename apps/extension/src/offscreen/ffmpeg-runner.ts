import { FFFSType, FFmpeg } from '@ffmpeg/ffmpeg';
import type { MuxerPort, MuxSource } from '../shared/ports/muxer.port';
import { err, ok } from '../shared/utils';

/**
 * ffmpeg.wasm の実行（要件定義 2.3 の映像・音声結合）。
 *
 * **リモートコードを実行しない**（要件定義 12 章 / Chrome Web Store ポリシー）。
 * ffmpeg.wasm の既定は CDN から core を取りに行くため、依存関係に固定した
 * ファイルを同梱し、拡張機能内の URL から読み込む
 * （`scripts/copy-ffmpeg.mjs` が `public/ffmpeg/` へ配置する）。
 *
 * **Offscreen Document でしか動かない。** WebAssembly のコンパイルには
 * `wasm-unsafe-eval`（manifest の `content_security_policy`）が要り、
 * Service Worker では長時間の処理が停止で中断される。
 *
 * **入力はファイルのまま渡す（WORKERFS）。** `writeFile` は中身を
 * ffmpeg 側のメモリ（MEMFS）へ複製するため、映像と音声を合わせたぶんだけ
 * 余分に載る。WORKERFS でマウントすれば、必要になった箇所だけが読まれる。
 */

/** 同梱したコアの位置。拡張機能内の絶対 URL にする。 */
const CORE_URL = 'ffmpeg/ffmpeg-core.js';
const WASM_URL = 'ffmpeg/ffmpeg-core.wasm';

/**
 * 32MB の wasm を読み込んでコンパイルする時間。
 *
 * 冷えた状態では数秒かかる。短すぎると、動く構成でも失敗として扱ってしまう。
 */
const LOAD_TIMEOUT_MS = 2 * 60_000;

/**
 * 1 回の実行の上限。壊れた入力で ffmpeg が終わらないことがある。
 *
 * 長尺を丸ごと結合すると、再エンコードしなくても分単位で掛かる。
 * 「終わらない」を弾くための最後の砦であって、通常の目安ではない。
 */
const EXEC_TIMEOUT_MS = 60 * 60_000;

/** 入力をマウントする位置。作業ディレクトリ上の名前は実際のファイル名と無関係。 */
const MOUNT_POINT = '/input';
const VIDEO_INPUT = 'video-input';
const AUDIO_INPUT = 'audio-input';
const OUTPUT = 'output.mp4';
const PROBE_OUTPUT = 'probe.txt';

export function createFfmpegRunner(): MuxerPort {
	/**
	 * 読み込み済みのインスタンス。
	 *
	 * **使い回す。** 32MB の wasm を保存のたびにコンパイルし直すと、
	 * 待ち時間の大半がそこになる。Offscreen Document は閉じないため、
	 * 一度読み込めば以降の保存でそのまま使える。
	 */
	let loading: Promise<FFmpeg> | undefined;

	async function instance(): Promise<FFmpeg> {
		loading ??= (async () => {
			const ffmpeg = new FFmpeg();

			const loaded = await Promise.race([
				ffmpeg
					.load({
						coreURL: chrome.runtime.getURL(CORE_URL),
						wasmURL: chrome.runtime.getURL(WASM_URL),
					})
					.then(() => true),
				new Promise<false>((resolve) => setTimeout(() => resolve(false), LOAD_TIMEOUT_MS)),
			]);

			if (!loaded) throw new Error('ffmpeg の読み込みがタイムアウトしました');
			return ffmpeg;
		})().catch((error: unknown) => {
			// 失敗したら次の保存で読み込み直せるようにする
			loading = undefined;
			throw error;
		});

		return loading;
	}

	/** 作業ディレクトリを空にする。前回の入出力を残さない。 */
	async function cleanup(ffmpeg: FFmpeg, names: readonly string[]): Promise<void> {
		for (const name of names) {
			// 存在しないファイルの削除は失敗する。片付けの失敗で結果を塗り替えない
			await ffmpeg.deleteFile(name).catch(() => undefined);
		}
	}

	/**
	 * 入力を ffmpeg から見える場所へ置き、そのパスを返す。
	 *
	 * まず WORKERFS でマウントする。使えない構成では中身を複製して置く
	 * （メモリは食うが、結合できないよりはよい）。
	 */
	async function attach(
		ffmpeg: FFmpeg,
		video: MuxSource,
		audio: MuxSource,
	): Promise<{ video: string; audio: string; mounted: boolean }> {
		try {
			await ffmpeg.createDir(MOUNT_POINT).catch(() => undefined);

			// WORKERFS は `File` をそのまま受け取る。Port 側は Blob グローバルを
			// 名指しできないため構造だけで受けており、ここで本来の型へ戻す
			const files = [video, audio] as unknown as File[];
			const mounted = await ffmpeg.mount(FFFSType.WORKERFS, { files }, MOUNT_POINT);
			if (mounted) {
				return {
					video: `${MOUNT_POINT}/${video.name}`,
					audio: `${MOUNT_POINT}/${audio.name}`,
					mounted: true,
				};
			}
		} catch {
			// マウントできない構成。複製して続ける
		}

		await ffmpeg.writeFile(VIDEO_INPUT, new Uint8Array(await video.arrayBuffer()));
		await ffmpeg.writeFile(AUDIO_INPUT, new Uint8Array(await audio.arrayBuffer()));
		return { video: VIDEO_INPUT, audio: AUDIO_INPUT, mounted: false };
	}

	/**
	 * H.265 の映像に付け直すタグ。不要なら空。
	 *
	 * `-c copy` で MP4 に入れると `hev1` が付くことがあり、macOS の標準
	 * プレイヤーでは映像が出ず音だけが鳴る。`hvc1` なら再生できる。
	 * Dolby Vision（`dvh1` 等）は別の情報を伴うため触らない。
	 */
	async function hevcTagArgs(ffmpeg: FFmpeg, input: string): Promise<string[]> {
		try {
			await ffmpeg.ffprobe([
				'-v',
				'error',
				'-select_streams',
				'v:0',
				'-show_entries',
				'stream=codec_name,codec_tag_string',
				'-of',
				'default=noprint_wrappers=1:nokey=1',
				input,
				'-o',
				PROBE_OUTPUT,
			]);
			const [codec, tag] = String(await ffmpeg.readFile(PROBE_OUTPUT, 'utf8')).split('\n');
			return codec?.trim() === 'hevc' && tag?.startsWith('dv') !== true ? ['-tag:v', 'hvc1'] : [];
		} catch {
			// 調べられなくても結合はできる。タグだけのために保存を失敗させない
			return [];
		}
	}

	return {
		async mux(video, audio) {
			let ffmpeg: FFmpeg | undefined;
			let mounted = false;

			try {
				ffmpeg = await instance();
				const inputs = await attach(ffmpeg, video, audio);
				mounted = inputs.mounted;

				// **再エンコードしない（`-c copy`）。** 中身はそのままに
				// 容器だけを 1 つにまとめる。時間もかからず品質も落ちない
				const code = await ffmpeg.exec(
					[
						'-i',
						inputs.video,
						'-i',
						inputs.audio,
						'-map',
						'0:v:0',
						'-map',
						'1:a:0',
						'-c',
						'copy',
						...(await hevcTagArgs(ffmpeg, inputs.video)),
						'-movflags',
						'faststart',
						OUTPUT,
					],
					EXEC_TIMEOUT_MS,
				);

				if (code !== 0) return err({ reason: 'mux-failed' });

				const output = await ffmpeg.readFile(OUTPUT);

				// readFile は文字列も返しうる（encoding 指定時）。ここでは常にバイト列
				if (typeof output === 'string') return err({ reason: 'mux-failed' });

				return ok(new Uint8Array(output.slice().buffer));
			} catch {
				// 読み込み失敗・メモリ不足・タイムアウト。呼び出し側は
				// 取得済みのデータを片付ける必要があるため、例外にしない
				return err({ reason: 'mux-failed' });
			} finally {
				if (ffmpeg !== undefined) {
					// 成否によらず片付ける。残すと次の実行の入力とぶつかる
					await cleanup(ffmpeg, [
						PROBE_OUTPUT,
						OUTPUT,
						...(mounted ? [] : [VIDEO_INPUT, AUDIO_INPUT]),
					]);
					if (mounted) await ffmpeg.unmount(MOUNT_POINT).catch(() => undefined);
				}
			}
		},
	};
}

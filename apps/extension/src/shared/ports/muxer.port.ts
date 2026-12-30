import type { Result } from '../utils';

/**
 * 映像と音声の結合（要件定義 2.3）。
 *
 * DASH は映像と音声を別の Representation へ分けられる。1 本のファイルに
 * するには容器をまとめ直す必要があり、実体は ffmpeg.wasm が担う。
 * コアロジック層はこの interface だけを知る。
 */

/** 結合できなかった理由。MuxerPort からのみ参照する */
type MuxFailure = { reason: 'mux-failed' };

/**
 * 結合の入力。実体は OPFS 上のファイル（`File`）。
 *
 * **`File` / `Blob` を名指ししない。** コアロジック層は Blob グローバルへ
 * 触れない約束のため（biome の noRestrictedGlobals / docs/アーキテクチャ.md）、
 * 必要な形だけを書く。取得済みのバイト列をそのまま渡さないのは、
 * 映像と音声の両方をメモリに載せると結合できる大きさが半分になるため。
 */
export type MuxSource = {
	/** ffmpeg の作業ディレクトリ上での名前になる */
	readonly name: string;
	readonly size: number;
	/** 読み出し。ファイルとして渡せない環境での退避経路で使う */
	arrayBuffer: () => Promise<ArrayBuffer>;
};

export type MuxerPort = {
	/**
	 * 映像と音声を 1 つの mp4 にまとめる。
	 *
	 * **再エンコードしない。** 中身はそのままに容器だけを差し替える。
	 * 失敗は**例外にせず**返す（取得済みのデータを呼び出し側が片付けるため）。
	 */
	mux: (video: MuxSource, audio: MuxSource) => Promise<Result<Uint8Array<ArrayBuffer>, MuxFailure>>;
};

/**
 * セグメントの取得・結合の依頼先。
 *
 * Manifest V3 の Service Worker では `URL.createObjectURL` が使えず、
 * 長時間の取得も停止で中断される。実体は Offscreen Document が担う
 * （要件定義 2.6 / 2.7）。Background はこの interface だけを知る。
 */

export type AssemblyJob = {
	/** 進捗と結果を突き合わせるための ID。DownloadTask の ID を使う */
	taskId: string;
	/** HLS の Media Playlist、DASH の MPD、または動画ファイルの絶対 URL */
	manifestUrl: string;
	/** HLS の分離音声プレイリスト */
	audioManifestUrl?: string;
	/** 取得するものの種類。`direct` は動画ファイルそのもので、解析も結合もしない */
	format: 'hls' | 'dash' | 'direct';
	/**
	 * DASH で保存する Representation の `id`。
	 *
	 * **位置でも URL でもなく、配信側が付けた識別子で選ぶ。** 位置は再解析で
	 * 変わり、URL は署名付きなら取得のたびに変わる。
	 */
	representationId?: string;
	/** 合計サイズの上限（バイト） */
	maxBytes: number;
	/**
	 * プライベートネットワーク宛のセグメントを許すか。
	 *
	 * 検出元のメディア URL 自体がプライベートな場合にのみ真にする。
	 * ページが差し替えられない値（webRequest で観測した URL）を材料にする。
	 */
	allowPrivateHosts: boolean;
	/** ページが送っていた Referer と、そのときの宛先。同じものを付けて取得する */
	observedReferrer?: { referrer: string; sourceUrl: string };
};

export type AssemblerPort = {
	/** 組み立てを依頼する。進捗と結果は通知として返る */
	start: (job: AssemblyJob) => Promise<void>;

	/** 進行中の組み立てを止める。すでに終わっていても失敗にしない */
	cancel: (taskId: string) => Promise<void>;

	/** 組み立て役が動いているか。落ちていれば、進行中の取得はもう終わらない */
	isRunning: () => Promise<boolean>;

	/** オブジェクト URL を解放する。保存が終わった後に呼ぶ */
	release: (objectUrl: string) => Promise<void>;
};

import type { SegmentSinkPort } from '../shared/ports/segment-sink.port';

/**
 * 組み立て中のファイルの置き場（OPFS）。
 *
 * **メモリに全体を載せないための層。** 取得したセグメントを配列へ溜めて
 * `new Blob([...parts])` すると、出来上がるファイルの大きさがそのまま
 * メモリの上限になる（要件定義 2.6 の「Blob 組み立て方式」）。
 * ここでは Origin Private File System 上のファイルへ逐次書き込み、
 * 書き終えてから `File` としてオブジェクト URL を発行する。
 * 発行した URL が指すのはディスク上の実体なので、`chrome.downloads` が
 * 読み出す間もメモリを占有しない。
 *
 * **OPFS は Offscreen Document を閉じても残る。** 保存の完了・失敗で必ず
 * `releaseObjectUrl` まで辿り着かせ、辿り着かなかったぶんは次回の起動時に
 * `clearAbandoned` で消す。放っておくとディスクを食い潰す。
 */

/** 組み立て用のファイルを置くディレクトリ。ここ以外は触らない。 */
const DIRECTORY = 'assemblies';

let directory: Promise<FileSystemDirectoryHandle> | undefined;

function assemblies(): Promise<FileSystemDirectoryHandle> {
	directory ??= navigator.storage
		.getDirectory()
		.then((root) => root.getDirectoryHandle(DIRECTORY, { create: true }));
	return directory;
}

/**
 * 発行済みのオブジェクト URL と、その実体のファイル名。
 *
 * 解放のときに消すファイルを引くために持つ。**URL を解放するだけでは
 * ディスク上の実体は消えない。**
 */
const published = new Map<string, string>();

export type AssemblyFile = {
	/** 取得制御へ渡す書き出し先 */
	sink: SegmentSinkPort;
	/** 書き終えて `File` として取り出す。ffmpeg の入力に使う */
	close: () => Promise<File>;
	/** 書き終えて保存用のオブジェクト URL を発行する */
	publish: (mimeType: string) => Promise<{ objectUrl: string; bytes: number }>;
	/** 中身ごと捨てる。書きかけでも呼べる */
	discard: () => Promise<void>;
};

/**
 * 書き込み先のファイルを 1 つ用意する。
 *
 * 名前は毎回作り直す。同じ名前を使い回すと、走り直しと前の実行が
 * 同じ実体を奪い合う。
 */
export async function createAssemblyFile(): Promise<AssemblyFile> {
	const dir = await assemblies();
	const name = crypto.randomUUID();
	const handle = await dir.getFileHandle(name, { create: true });
	const writable = await handle.createWritable();
	let open = true;

	async function finish(): Promise<File> {
		if (open) {
			await writable.close();
			open = false;
		}
		return handle.getFile();
	}

	return {
		sink: {
			async write(bytes) {
				await writable.write(bytes);
			},
		},

		close: finish,

		async publish(mimeType) {
			const file = await finish();

			// **`slice` はコピーではない。** ディスク上の実体を指したまま
			// MIME タイプだけを付け替える。中身に合った型を付けないと、
			// 保存先によっては拡張子まで書き換えられる
			const objectUrl = URL.createObjectURL(file.slice(0, file.size, mimeType));
			published.set(objectUrl, name);

			return { objectUrl, bytes: file.size };
		},

		async discard() {
			if (open) {
				open = false;
				// 書きかけのストリームは close ではなく abort で捨てる
				await writable.abort().catch(() => undefined);
			}
			await dir.removeEntry(name).catch(() => undefined);
		},
	};
}

/**
 * オブジェクト URL を解放し、実体も消す。
 *
 * 発行していない URL を渡されても失敗にしない。Background 側は保存の
 * 完了・失敗・中止のどれからでも呼ぶため、二重に届くことがある。
 */
export async function releaseObjectUrl(objectUrl: string): Promise<void> {
	URL.revokeObjectURL(objectUrl);

	const name = published.get(objectUrl);
	if (name === undefined) return;
	published.delete(objectUrl);

	const dir = await assemblies();
	await dir.removeEntry(name).catch(() => undefined);
}

/**
 * 前回までの残骸を消す。
 *
 * Offscreen Document が閉じるとオブジェクト URL は失効するが、OPFS 上の
 * 実体は残る。**起動直後に消す。** この時点で有効な URL は 1 つも無い。
 */
export async function clearAbandoned(): Promise<void> {
	try {
		const dir = await assemblies();
		const names: string[] = [];
		for await (const name of dir.keys()) names.push(name);
		for (const name of names) await dir.removeEntry(name).catch(() => undefined);
	} catch {
		// OPFS を開けない環境でも組み立て自体は試させる
	}
}

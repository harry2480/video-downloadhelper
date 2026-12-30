import type { DetectedMedia } from '../shared/types';
import { resolveTrackKind } from './detected-media.model';
import { toDedupeKey } from './url';

/**
 * 利用者に見せる検出結果だけを返す（要件定義 2.1 の重複排除）。
 *
 * HLS のプレイヤーは Master を読んだ後、再生する画質の Media Playlist も読む。
 * 通信としては別々に検出されるため、そのまま並べると 1 本の動画が
 * 画質の数だけ増えて見える。Master の画質一覧から辿れるものは隠す。
 *
 * **検出結果からは消さず、見せる段階で除く。** 子が Master より先に検出される
 * ことも、Master の解析が遅れることもある。毎回計算すれば順番に依存しない。
 *
 * 照合は重複判定と同じキーで行う。署名などのクエリが違う URL は別物として残す
 * （`toDedupeKey` を参照）。
 *
 * 音声だけのものは後ろへ回す。動画のつもりで先頭の音声を保存しないため。
 *
 * @param keepIds 隠さないメディアの id。保存の状態を持つものを渡す。
 *   隠すと進捗と「中止」の操作に辿り着けなくなる
 */
export function selectVisibleMedia(
	list: readonly DetectedMedia[],
	keepIds: ReadonlySet<string> = new Set(),
): DetectedMedia[] {
	const childKeys = collectChildPlaylistKeys(list);

	const visible = list.filter((media) => {
		if (media.type !== 'hls') return true;
		// 画質一覧を持つものは親。互いを指し合う Master があっても、両方は消さない
		if (media.variants !== undefined) return true;
		return !childKeys.has(media.dedupeKey) || keepIds.has(media.id);
	});

	const isAudioOnly = (media: DetectedMedia) => resolveTrackKind(media) === 'audio-only';
	return [
		...visible.filter((media) => !isAudioOnly(media)),
		...visible.filter((media) => isAudioOnly(media)),
	];
}

/** Master の画質一覧から辿れるプレイリスト（分離音声を含む）のキーを集める。 */
function collectChildPlaylistKeys(list: readonly DetectedMedia[]): Set<string> {
	const keys = new Set<string>();

	for (const media of list) {
		if (media.type !== 'hls') continue;
		for (const variant of media.variants ?? []) {
			for (const url of [variant.url, variant.audioUrl]) {
				if (url === undefined) continue;
				const key = toDedupeKey(url);
				if (key.ok) keys.add(key.value);
			}
		}
	}

	return keys;
}

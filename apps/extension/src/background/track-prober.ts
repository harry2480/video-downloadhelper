import { applyTrackKind, observedReferrer } from '../media/detected-media.model';
import { normalizeMimeType } from '../media/media-type';
import { probeTracks } from '../media/track-probe';
import { selectVisibleMedia } from '../media/visible-media';
import type { MediaFetcherPort } from '../shared/ports/media-fetcher.port';
import type { DetectedMedia, TrackKind, TrackSample } from '../shared/types';
import { isPrivateHostUrl } from '../shared/utils';
import type { MediaRegistry } from './media-registry';

/**
 * 検出したメディアに映像と音声のどちらが入っているかを調べる。
 *
 * 音声だけのプレイリストやファイルは、動画と同じ形式で検出される。
 * 区別を付けないと、動画のつもりで音声だけを保存してしまう。
 *
 * **調べるのは紛らわしいものだけ。** ファイルの先頭を余分に取得するため、
 * Master の画質一覧から辿れるものや、1 つしか無い動画ファイルでは行わない。
 * 分からなくても保存は妨げない（表示が付かないだけ）。
 */

/** 最初に読む長さ。TS の表も MP4 の見出しも、普通はこの中に収まる。 */
const HEAD_BYTES = 64 * 1024;

/** 1 件あたりの取得回数の上限。索引が末尾にある MP4 でも 3 回で届く。 */
const MAX_READS = 3;

/**
 * タブあたりに調べる件数の上限。ページ遷移で回復する。
 *
 * 検出する URL はページ側が決められる。Cookie 付きの取得を増幅させない。
 */
const MAX_PROBES_PER_TAB = 40;

export class TrackProber {
	/** 調べた（調べている）もの。結果が出なかったものも繰り返さない */
	private readonly attempted = new Map<number, Set<string>>();

	constructor(
		private readonly fetcher: MediaFetcherPort,
		private readonly registry: MediaRegistry,
	) {}

	/** タブの検出結果が変わったときに呼ぶ。 */
	async probePending(
		tabId: number,
		media: readonly DetectedMedia[],
		generation: number,
	): Promise<void> {
		for (const { item, sample } of pickTargets(media)) {
			// 取得には時間が掛かる。遷移後のページを旧ページの結果で書き換えない
			if (generation !== this.registry.currentGeneration(tabId)) return;
			if (!this.claim(tabId, item.dedupeKey)) continue;

			const kind = await this.probe(sample, item);
			if (kind === undefined) continue;

			await this.registry.update(tabId, item.dedupeKey, generation, (current) =>
				applyTrackKind(current, kind),
			);
		}
	}

	/** 当該タブの記録を捨てる。ページ遷移・タブ破棄時に呼ぶ。 */
	forgetTab(tabId: number): void {
		this.attempted.delete(tabId);
	}

	/** まだ調べておらず、上限にも達していなければ印を付けて true を返す。 */
	private claim(tabId: number, dedupeKey: string): boolean {
		const attempted = this.attempted.get(tabId) ?? new Set<string>();
		if (attempted.has(dedupeKey) || attempted.size >= MAX_PROBES_PER_TAB) return false;

		attempted.add(dedupeKey);
		this.attempted.set(tabId, attempted);
		return true;
	}

	private async probe(sample: TrackSample, item: DetectedMedia): Promise<TrackKind | undefined> {
		let offset = sample.offset ?? 0;
		let length = HEAD_BYTES;
		const referrer = observedReferrer(item);

		for (let read = 0; read < MAX_READS; read += 1) {
			const fetched = await this.fetcher.fetchRange(sample.url, {
				offset,
				length,
				allowPrivateHosts: isPrivateHostUrl(item.sourceUrl),
				...(referrer !== undefined && { observedReferrer: referrer }),
			});
			if (!fetched.ok) return undefined;

			const result = probeTracks(fetched.bytes);
			if (result.type === 'known') return result.kind;
			if (result.type === 'unknown') return undefined;

			offset += result.offset;
			length = result.length;
		}
		return undefined;
	}
}

/** 調べる対象と、その位置を選ぶ。 */
function pickTargets(
	media: readonly DetectedMedia[],
): { item: DetectedMedia; sample: TrackSample }[] {
	// Master の解析待ちがある間は、画質一覧から辿れる子かどうかが決まらない。
	// 解析が終われば検出結果が変わり、もう一度呼ばれる
	const isAnalyzing = media.some(
		(item) =>
			item.type === 'hls' && item.manifestResolved !== true && item.unsupportedReason === undefined,
	);
	const files = media.filter(isMp4File);

	return selectVisibleMedia(media).flatMap((item) => {
		if (item.trackKind !== undefined || item.unsupportedReason !== undefined) return [];
		if (item.drm === true) return [];

		if (item.type === 'hls') {
			return isAnalyzing || item.trackSample === undefined
				? []
				: [{ item, sample: item.trackSample }];
		}
		// 動画ファイルが 1 つなら取り違えようがない
		return files.length > 1 && isMp4File(item) ? [{ item, sample: { url: item.sourceUrl } }] : [];
	});
}

/** 中身を読める動画ファイルか。WebM は対応していない。 */
function isMp4File(media: DetectedMedia): boolean {
	if (media.type !== 'direct') return false;
	return media.mimeType === undefined || !normalizeMimeType(media.mimeType).includes('webm');
}

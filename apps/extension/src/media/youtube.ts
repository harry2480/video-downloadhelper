/** 検索UI用の既知の効果音だけを除外する。容量で本編と判別しない。 */
export function isYouTubeSearchSound(url: string): boolean {
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
		return (
			(host === 'youtube.com' || host.endsWith('.youtube.com')) &&
			/^\/s\/search\/audio\/(failure|open|no_input|success)\.mp3$/.test(parsed.pathname)
		);
	} catch {
		return false;
	}
}

export const UMP_UNSUPPORTED =
	'本編の配信を検出しました。この配信方式の映像・音声の取得と結合にはまだ対応していません';

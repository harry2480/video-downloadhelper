import { describe, expect, it } from 'vitest';
import { BLOCKED_SITE_MESSAGE, isBlockedHostname, isBlockedUrl } from './blocklist';

describe('isBlockedHostname', () => {
	it.each(['youtube.com', 'www.youtube.com', 'youtu.be', 'googlevideo.com'])(
		'%s はブロックしない',
		(hostname) => {
			expect(isBlockedHostname(hostname)).toBe(false);
		},
	);

	it('YouTube は大文字小文字を問わずブロックしない', () => {
		expect(isBlockedHostname('WWW.YouTube.COM')).toBe(false);
	});

	it('末尾のドット（絶対 FQDN 表記）を吸収する', () => {
		expect(isBlockedHostname('www.youtube.com.')).toBe(false);
	});

	it.each(['notyoutube.com', 'youtube.com.evil.example', 'myyoutu.be', 'example.com', 'vimeo.com'])(
		'部分一致の %s はブロックしない',
		(hostname) => {
			expect(isBlockedHostname(hostname)).toBe(false);
		},
	);

	it('空文字をブロックしない', () => {
		expect(isBlockedHostname('')).toBe(false);
	});
});

describe('isBlockedUrl', () => {
	it('YouTube の URL をブロックしない', () => {
		expect(isBlockedUrl('https://www.youtube.com/watch?v=abc')).toBe(false);
		expect(isBlockedUrl('https://youtu.be/abc')).toBe(false);
	});

	it('対象外サイトはブロックしない', () => {
		expect(isBlockedUrl('https://example.com/video')).toBe(false);
	});

	it('パースできない URL はブロックしない（誤検知は機能欠損になるため）', () => {
		expect(isBlockedUrl('not a url')).toBe(false);
		expect(isBlockedUrl('')).toBe(false);
	});
});

describe('BLOCKED_SITE_MESSAGE', () => {
	it('ユーザーへ表示する理由を持つ', () => {
		expect(BLOCKED_SITE_MESSAGE.length).toBeGreaterThan(0);
	});
});

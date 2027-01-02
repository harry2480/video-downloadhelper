import { describe, expect, it } from 'vitest';
import { refererRules, tagUrl } from './referer';

const observed = {
	referrer: 'https://example.com/watch?v=1',
	sourceUrl: 'https://cdn.example.net:8443/master.m3u8',
};

describe('tagUrl', () => {
	it('目印を付け、元のフラグメントは置き換える', () => {
		expect(tagUrl('https://a.example/v.mp4?x=1', 7)).toBe('https://a.example/v.mp4?x=1#vdh-7');
		expect(tagUrl('https://a.example/v.mp4#t=10', 7)).toBe('https://a.example/v.mp4#vdh-7');
	});
});

describe('refererRules', () => {
	it('配信元と参照元には同じ値を、それ以外にはオリジンだけを付ける', () => {
		expect(refererRules(observed, 7)).toEqual([
			{
				urlFilter: '|https://cdn.example.net:8443/*#vdh-7|',
				referer: observed.referrer,
				priority: 2,
			},
			{ urlFilter: '|https://example.com/*#vdh-7|', referer: observed.referrer, priority: 2 },
			{ urlFilter: '|https://*#vdh-7|', referer: 'https://example.com/', priority: 1 },
		]);
	});

	it('暗号化されたページの URL を、平文の宛先へは付けない', () => {
		const rules = refererRules({ ...observed, sourceUrl: 'http://cdn.example.net/v.mp4' }, 7);

		expect(rules.every((rule) => rule.urlFilter.startsWith('|https://'))).toBe(true);
	});

	it('平文のページなら、どちらの宛先にも付ける', () => {
		const rules = refererRules(
			{ referrer: 'http://example.com/a', sourceUrl: 'http://example.com/v.mp4' },
			7,
		);

		expect(rules.map((rule) => rule.urlFilter)).toEqual([
			'|http://example.com/*#vdh-7|',
			'|http*#vdh-7|',
		]);
	});

	it('http(s) でない値は使わない', () => {
		expect(refererRules({ ...observed, referrer: 'javascript:alert(1)' }, 7)).toEqual([]);
	});
});

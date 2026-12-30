import { describe, expect, it } from 'vitest';
import { parseContentRangeTotal } from './request-detector';

describe('request detector size parsing', () => {
	it('Content-Range の全体サイズを優先できる', () => {
		expect(parseContentRangeTotal('bytes 0-1023/123456')).toBe(123456);
	});

	it('不完全な Content-Range は無視する', () => {
		expect(parseContentRangeTotal('bytes 0-1023/*')).toBeUndefined();
		expect(parseContentRangeTotal('not-a-range')).toBeUndefined();
	});
});

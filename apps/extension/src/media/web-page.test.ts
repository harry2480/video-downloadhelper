import { describe, expect, it } from 'vitest';
import { looksLikeWebPage } from './web-page';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('looksLikeWebPage', () => {
	it.each([
		'<!DOCTYPE html><html>',
		'<html lang="ja">',
		'\n\n  <head><title>403</title>',
		'\uFEFF<!doctype html>',
		'<script>location.href="/login"</script>',
	])('Web ページと見なす: %j', (text) => {
		expect(looksLikeWebPage(bytes(text))).toBe(true);
	});

	it.each([
		'#EXTM3U\n#EXTINF:10,\nseg0.ts',
		'<?xml version="1.0"?><MPD>',
		'<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">',
		'',
	])('動画側の応答は見なさない: %j', (text) => {
		expect(looksLikeWebPage(bytes(text))).toBe(false);
	});

	it('動画のバイト列は見なさない', () => {
		expect(looksLikeWebPage(new Uint8Array([0x47, 0x40, 0x00, 0x10]))).toBe(false);
		expect(looksLikeWebPage(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]))).toBe(false);
	});
});

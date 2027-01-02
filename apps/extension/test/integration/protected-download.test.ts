import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FILENAME_EXTENSION_PATH, popupUrl } from '../e2e/fixtures';
import { FIXTURES_DIR } from '../e2e/static-server';
import {
	countAssemblyFiles,
	type Harness,
	readStoredTasks,
	resolveTabId,
	searchDownloads,
	snapshot,
	startHarness,
	stopHarness,
	waitFor,
} from './helpers';

/**
 * 保存名と中身が、外側の事情で壊れないことの Integration テスト。
 *
 * - ダウンロード名に介入する別の拡張機能が入っている
 * - 配信元が参照元を確かめ、合わなければ 200 のまま HTML を返す
 */

let harness: Harness;

beforeAll(async () => {
	harness = await startHarness([FILENAME_EXTENSION_PATH]);

	// Playwright の既定では保存名が GUID に置き換わる。ブラウザが決めた名前を
	// 確かめたいので、ブラウザ本来の保存に戻す（保存先は Preferences で指定済み）
	const page = await harness.context.newPage();
	const session = await harness.context.newCDPSession(page);
	await session.send('Browser.setDownloadBehavior', { behavior: 'default' });
	await page.close();
}, 60_000);

afterAll(async () => {
	await stopHarness(harness);
});

/** ページを開いて保存ボタンを押し、終わったタスクを返す。 */
async function saveFrom(pathname: string) {
	const contentPage = await harness.context.newPage();
	await contentPage.goto(`${harness.server.origin}/${pathname}`);
	const tabId = await resolveTabId(harness, `/${pathname}`);

	const popup = await harness.context.newPage();
	await popup.goto(popupUrl(harness.extensionId));
	// ポップアップのタブがアクティブになるため、いったん元のタブへ戻す
	await contentPage.bringToFront();
	await popup.reload();

	try {
		await popup.getByRole('button', { name: '保存' }).click({ timeout: 20_000 });

		const task = await waitFor(
			async () => (await readStoredTasks(harness))?.find((item) => item.tabId === tabId),
			(item) => item?.status === 'completed' || item?.status === 'failed',
			{ timeoutMs: 20_000, label: `${pathname} の保存`, diagnose: () => snapshot(harness) },
		);
		const item = (await searchDownloads(harness)).find(({ id }) => id === task?.browserDownloadId);
		return { task, file: item?.filename };
	} finally {
		await popup.close();
		await contentPage.close();
	}
}

const fixture = (relative: string) => readFile(path.join(FIXTURES_DIR, relative));

describe('ダウンロード名に介入する拡張機能があるとき', () => {
	it('動画ファイルの名前と拡張子が残る', async () => {
		const { task, file } = await saveFrom('media-mp4.html');

		expect(task?.status).toBe('completed');
		expect(path.dirname(file ?? '')).toContain(path.basename(harness.downloadDir));
		expect(path.basename(file ?? '')).toBe('MP4 を読み込むページ.mp4');
	}, 60_000);

	it('HLS を結合したファイルの名前と拡張子が残る', async () => {
		const { task, file } = await saveFrom('media-hls.html');

		expect(task?.status).toBe('completed');
		expect(path.basename(file ?? '')).toMatch(/^HLS マニフェストを読み込むページ.*\.ts$/);
	}, 60_000);
});

describe('参照元を確かめる配信元', () => {
	it('ページと同じ Referer を付けて動画を保存する', async () => {
		const { task, file } = await saveFrom('guarded/media-mp4.html');

		expect(task).toMatchObject({ status: 'completed' });
		expect(await readFile(file ?? '')).toEqual(await fixture('sample.mp4'));
	}, 60_000);

	it('HLS のマニフェストとセグメントにも Referer を付ける', async () => {
		const { task, file } = await saveFrom('guarded/media-hls.html');

		expect(task).toMatchObject({ status: 'completed' });
		expect(await readFile(file ?? '')).toEqual(
			Buffer.concat([await fixture('hls/1080p/seg0.ts'), await fixture('hls/1080p/seg1.ts')]),
		);
	}, 60_000);

	it('並行して取るセグメントが別ホストへ転送されても、Referer が付く', async () => {
		const { task, file } = await saveFrom('guarded/media-hls-moved.html');

		expect(task).toMatchObject({ status: 'completed' });
		const [first, second] = [
			await fixture('hls/1080p/seg0.ts'),
			await fixture('hls/1080p/seg1.ts'),
		];
		expect(await readFile(file ?? '')).toEqual(Buffer.concat([first, second, first]));
	}, 60_000);

	it('使い終えたルールを残さない', async () => {
		const worker = harness.context
			.serviceWorkers()
			.find((item) => item.url().includes(harness.extensionId));

		await expect
			.poll(() =>
				worker?.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).length),
			)
			.toBe(0);
	});

	it('それでも HTML が返ってきたら、保存せずに理由を伝える', async () => {
		const before = (await readdir(harness.downloadDir)).length;

		const { task, file } = await saveFrom('media-player-only.html');

		expect(task).toMatchObject({
			status: 'failed',
			error: expect.stringContaining('Web ページが返ってきました'),
		});
		expect(file).toBeUndefined();
		expect(await readdir(harness.downloadDir)).toHaveLength(before);
		await expect.poll(() => countAssemblyFiles(harness)).toBe(0);
	}, 60_000);
});

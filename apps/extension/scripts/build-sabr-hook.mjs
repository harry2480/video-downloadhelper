// ページ内フック（MAIN world）を単体のスクリプトとして組み立てる。
//
// **CRXJS のローダーを通せない。** manifest の `content_scripts` へ書くと、
// CRXJS は本体を動的 import で読み込むローダーに差し替える。ISOLATED world の
// Content Script はページの CSP を受けないため問題にならないが、MAIN world の
// スクリプトは**ページと同じ CSP に縛られる**。YouTube の CSP では
// `chrome-extension:` の読み込みが止まり、フックが動かない。
//
// そこで、依存を取り込んだ 1 ファイル（IIFE）を public/ へ出し、
// `chrome.scripting.registerContentScripts` からブラウザ自身に注入させる
// （`background/main-world-hook.ts`）。ブラウザが注入するぶんには CSP を受けない。
import { build } from 'vite';

const OUTPUT = 'sabr-hook.js';

await build({
	// 拡張機能本体の設定（CRXJS）を読ませない。これは独立した 1 ファイル
	configFile: false,
	logLevel: 'warn',
	// 出力先が public/ 自身。既存の資産を再度取り込ませない
	publicDir: false,
	build: {
		outDir: 'public',
		emptyOutDir: false,
		target: 'chrome120',
		lib: {
			entry: 'src/content/sabr-hook.ts',
			// import を残さない形。読み込んだ時点で副作用として実行される
			formats: ['iife'],
			name: 'videoDownloadHelperSabrHook',
			fileName: () => OUTPUT,
		},
	},
});

console.info(`built: public/${OUTPUT}`);

import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

// 安卓九宫格页面的独立构建入口，产出 dist-mobile，与桌面端 dist 互不影响。
// 版本兜底不再写死：漏设 VITE_APP_VERSION 时按 package.json 当前版本编进包里，
// 免得把旧版本号打进 APK、检查更新于是永远认为本机比清单旧。
const appVersion =
  process.env.VITE_APP_VERSION ||
  JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

export default defineConfig({
  root: 'mobile',
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  build: {
    outDir: '../dist-mobile',
    emptyOutDir: true,
    target: 'es2017',
    minify: 'esbuild',
    sourcemap: false,
  },
});

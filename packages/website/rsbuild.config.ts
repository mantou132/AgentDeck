import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { pluginGemkit } from '@mantou/gemkit/plugin';
import { defineConfig, type RsbuildPlugin } from '@rsbuild/core';

const appPackage = path.resolve(import.meta.dirname, '../agentdeck');
const appDist = path.resolve(import.meta.dirname, 'dist/web/app');

/**
 * 构建期把 `packages/agentdeck` 以 `/app/` 前缀打进 `dist/web/app`，位于 `pluginGemkit` 之前，
 * 以便 Gemkit 随后的预压缩与 Vercel 静态输出一并包含 `/app`。
 */
const agentDeckAppPlugin: RsbuildPlugin = {
  name: 'website-agentdeck-app',
  setup(api) {
    api.onAfterBuild(({ stats }) => {
      if (stats?.hasErrors()) return;
      rmSync(appDist, { recursive: true, force: true });
      execFileSync('pnpm', ['run', 'build'], {
        cwd: appPackage,
        stdio: 'inherit',
        env: { ...process.env, ASSET_PREFIX: '/app/', DIST_DIR: appDist },
      });
    });
  },
};

export default defineConfig({
  plugins: [agentDeckAppPlugin, pluginGemkit({ title: 'AgentDeck', site: 'https://agentdeck.xianqiao.wang' })],
  dev: {
    // 文档不是模块，由页面在服务端读取，修改后刷新页面
    watchFiles: { paths: ['../../docs', '../../PRIVACY_POLICY.md'], type: 'reload-page' },
  },
  server: {
    host: '0.0.0.0',
  },
});

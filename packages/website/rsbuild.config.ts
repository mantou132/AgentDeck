import { pluginGemkit } from '@mantou/gemkit/plugin';
import { defineConfig } from '@rsbuild/core';

export default defineConfig({
  plugins: [pluginGemkit({ title: 'AgentDeck' })],
  dev: {
    // 文档不是模块，由页面在服务端读取，修改后刷新页面
    watchFiles: { paths: ['../../docs', '../../PRIVACY_POLICY.md'], type: 'reload-page' },
  },
});

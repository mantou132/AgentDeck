#!/usr/bin/env node
/**
 * Programmatically records crisp, reproducible 60fps H.264 screen-recording clips
 * from the real built AgentDeck frontend using Playwright + CDP screencast + FFmpeg.
 *
 * Usage:
 *   node distribution/videos/generate.mjs
 *   node distribution/videos/generate.mjs --lang=zh-CN --clip=dispatch-and-steer,approve-permission
 *   node distribution/videos/generate.mjs --theme=light --scale=2
 *   node distribution/videos/generate.mjs --list
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../packages/agentdeck/node_modules/@playwright/test/index.mjs';
import { createVideoMockData } from './mock-data.mjs';
import { attachInteractiveMockRelay } from './mock-relay.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const distDir = path.join(repoRoot, 'packages/agentdeck/dist');
const outDir = path.join(__dirname, 'out');
const tmpDir = path.join(__dirname, 'tmp');

const VIEWPORT = { width: 412, height: 892 };

const CHROME_CANDIDATES = [
  process.env.E2E_CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].filter(Boolean);

const executablePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!executablePath) {
  throw new Error('No Chrome/Chromium binary found. Set E2E_CHROME_PATH.');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function startStaticServer(rootDir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      let filePath = path.join(rootDir, urlPath === '/' ? 'index.html' : urlPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(rootDir, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function parseArgs(argv) {
  const args = {
    langs: ['en-US', 'zh-CN'],
    theme: 'dark',
    scale: 3,
    fps: 60,
    touch: true,
    clips: null,
    list: false,
  };
  for (const raw of argv.slice(2)) {
    if (raw === '--list') args.list = true;
    else if (raw === '--no-touch') args.touch = false;
    else if (raw.startsWith('--lang=')) args.langs = raw.slice(7).split(',').filter(Boolean);
    else if (raw.startsWith('--theme=')) args.theme = raw.slice(8);
    else if (raw.startsWith('--scale=')) args.scale = Math.max(1, Math.min(3, Number(raw.slice(8)) || 3));
    else if (raw.startsWith('--fps=')) args.fps = Math.max(24, Math.min(60, Number(raw.slice(6)) || 60));
    else if (raw.startsWith('--clip=')) args.clips = raw.slice(7).split(',').filter(Boolean);
  }
  return args;
}

/**
 * Captures lossless PNG frames from Chromium's compositor via CDP screencast
 * and encodes them into a crisp constant-fps H.264 MP4 with FFmpeg.
 */
async function createRecorder(page, { frameDir, width, height, fps }) {
  fs.rmSync(frameDir, { recursive: true, force: true });
  fs.mkdirSync(frameDir, { recursive: true });

  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  let active = false;
  let startTimeSec = 0;

  cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
    try {
      await cdp.send('Page.screencastFrameAck', { sessionId });
    } catch {
      return;
    }
    if (!active) return;
    const index = frames.length;
    const file = path.join(frameDir, `frame-${String(index).padStart(5, '0')}.png`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    frames.push({
      file,
      timestamp: typeof metadata?.timestamp === 'number' ? metadata.timestamp : Date.now() / 1000,
    });
  });

  return {
    async start() {
      active = true;
      startTimeSec = Date.now() / 1000;
      await cdp.send('Page.startScreencast', {
        format: 'png',
        everyNthFrame: 1,
        maxWidth: width,
        maxHeight: height,
      });
      // Force one initial paint so frame 0 is always present at t=0
      await page.evaluate(() => {
        document.documentElement.dataset.recording = '1';
      });
      await page.waitForTimeout(120);
    },

    async stopAndEncode(outputFile) {
      await page.waitForTimeout(150);
      const endTimeSec = Date.now() / 1000;
      active = false;
      try {
        await cdp.send('Page.stopScreencast');
      } catch {
        // Ignore if session already closed
      }
      await cdp.detach();

      if (!frames.length) {
        throw new Error(`No frames captured for ${outputFile}`);
      }

      // Build ffconcat manifest using real frame deltas so pacing matches wall-clock time
      const lines = ['ffconcat version 1.0'];
      for (let i = 0; i < frames.length; i += 1) {
        const cur = frames[i];
        const nextTs =
          i + 1 < frames.length
            ? frames[i + 1].timestamp
            : Math.max(
                cur.timestamp + 0.15,
                cur.timestamp + (endTimeSec - startTimeSec - (cur.timestamp - frames[0].timestamp)),
              );
        const duration = Math.max(1 / fps, Math.min(5, nextTs - cur.timestamp));
        lines.push(`file '${cur.file.replace(/'/g, "'\\''")}'`);
        lines.push(`duration ${duration.toFixed(4)}`);
      }
      // Repeat the last frame once as required by ffmpeg concat demuxer
      lines.push(`file '${frames.at(-1).file.replace(/'/g, "'\\''")}'`);

      const manifestPath = path.join(frameDir, 'frames.ffconcat');
      fs.writeFileSync(manifestPath, `${lines.join('\n')}\n`);

      fs.mkdirSync(path.dirname(outputFile), { recursive: true });
      const res = spawnSync(
        'ffmpeg',
        [
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          manifestPath,
          '-vf',
          `fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2`,
          '-c:v',
          'libx264',
          '-preset',
          'medium',
          '-crf',
          '15',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          outputFile,
        ],
        { stdio: 'pipe' },
      );

      if (res.status !== 0) {
        throw new Error(`ffmpeg failed (${res.status}):\n${res.stderr?.toString() || ''}`);
      }

      fs.rmSync(frameDir, { recursive: true, force: true });
      const totalSec = Math.max(0.1, endTimeSec - startTimeSec);
      return { frameCount: frames.length, durationSec: totalSec };
    },
  };
}

/** Injects a clean translucent touch ripple at the tapped coordinates for promo clarity. */
async function showTouchRipple(page, x, y) {
  await page.evaluate(
    ({ cx, cy }) => {
      const dot = document.createElement('div');
      dot.style.cssText = `
        position: fixed;
        left: ${cx}px;
        top: ${cy}px;
        width: 40px;
        height: 40px;
        margin: -20px 0 0 -20px;
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.34);
        border: 2px solid rgba(255, 255, 255, 0.78);
        box-shadow: 0 2px 12px rgba(0, 0, 0, 0.28);
        pointer-events: none;
        z-index: 2147483647;
        transform: scale(0.55);
        opacity: 0.95;
        transition: transform 320ms cubic-bezier(0.22, 1, 0.36, 1), opacity 320ms ease-out;
      `;
      document.body.appendChild(dot);
      requestAnimationFrame(() => {
        dot.style.transform = 'scale(1.18)';
        dot.style.opacity = '0';
      });
      setTimeout(() => dot.remove(), 360);
    },
    { cx: x, cy: y },
  );
}

async function tapWithFeedback(page, locator, { touch, waitBefore = 120, waitAfter = 220 } = {}) {
  await locator.waitFor({ state: 'visible', timeout: 15_000 });
  const box = await locator.boundingBox();
  if (waitBefore) await page.waitForTimeout(waitBefore);
  if (touch && box) {
    await showTouchRipple(page, box.x + box.width / 2, box.y + box.height / 2);
  }
  await locator.tap();
  if (waitAfter) await page.waitForTimeout(waitAfter);
}

async function smoothScroll(page, selector, deltaY, steps = 18) {
  await page.evaluate(
    async ({ sel, dy, count }) => {
      const findScroller = () => {
        const el = document.querySelector(sel);
        if (!el) return null;
        if (el.scrollHeight > el.clientHeight + 2) return el;
        const inner = el.shadowRoot?.querySelector('[part="scroll"], .scroll, main') || el.querySelector('main');
        return inner || el;
      };
      const target = findScroller();
      if (!target) return;
      const step = dy / count;
      for (let i = 0; i < count; i += 1) {
        target.scrollBy(0, step);
        await new Promise((r) => setTimeout(r, 24));
      }
    },
    { sel: selector, dy: deltaY, count: steps },
  );
}

async function openPreparedPage(browser, baseUrl, mock, { lang, theme, scale }) {
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: scale,
    isMobile: true,
    hasTouch: true,
    colorScheme: theme,
    locale: lang,
    timezoneId: lang === 'zh-CN' ? 'Asia/Shanghai' : 'America/New_York',
  });

  await context.addInitScript(
    ({ langCode, hosts }) => {
      const primary = hosts[0];
      localStorage.setItem(
        'agentdeck.settings.v1',
        JSON.stringify({
          relayId: primary.relayId,
          agent: primary.agent,
          relayUrl: primary.relayUrl,
        }),
      );
      localStorage.setItem('agentdeck.language.v1', langCode);
      localStorage.setItem('agentdeck.relay_guide_seen.v1', '1');
      localStorage.setItem('agentdeck.pairing_history.v1', JSON.stringify(hosts));
    },
    { langCode: lang, hosts: mock.hosts },
  );

  const page = await context.newPage();
  page.on('pageerror', (err) => console.error(`  [pageerror ${lang}]`, err.message));
  await attachInteractiveMockRelay(page, mock);

  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.addStyleTag({
    content: `
      :root {
        --safe-area-inset-top: 54px !important;
        --safe-area-inset-bottom: 24px !important;
      }
    `,
  });

  await page.waitForSelector('deck-task-group', { timeout: 15_000 });
  await page.waitForSelector('deck-session-group', { timeout: 15_000 });
  await page.waitForTimeout(400);

  return { context, page };
}

const CLIPS = [
  {
    id: 'dispatch-and-steer',
    description: 'Open a session, dispatch a prompt, stream response, and steer mid-turn',
    async run(page, mock, { touch }) {
      await page.waitForTimeout(350);
      await tapWithFeedback(page, page.getByText(mock.sessions[0].title, { exact: false }).first(), {
        touch,
        waitAfter: 650,
      });
      await page.waitForSelector('deck-session-timeline', { timeout: 10_000 });

      const textarea = page.locator('deck-composer textarea').first();
      const sendBtn = page.locator('deck-composer button[aria-label]').last();

      await tapWithFeedback(page, textarea, { touch, waitAfter: 160 });
      await textarea.pressSequentially(mock.scripts.dispatchPrompt, { delay: 18 });
      await page.waitForTimeout(180);
      await tapWithFeedback(page, sendBtn, { touch, waitAfter: 650 });

      // Mid-turn steering while agent is still running
      await tapWithFeedback(page, textarea, { touch, waitAfter: 160 });
      await textarea.pressSequentially(mock.scripts.steerPrompt, { delay: 18 });
      await page.waitForTimeout(180);
      await tapWithFeedback(page, sendBtn, { touch, waitAfter: 250 });

      // Wait for post-steer completion text
      await page.getByText('15_000 ms', { exact: false }).first().waitFor({ state: 'visible', timeout: 12_000 });
      await page.waitForTimeout(1100);
    },
  },
  {
    id: 'approve-permission',
    description: 'Open a session waiting for permission, approve once, and see task finish',
    async run(page, mock, { touch }) {
      await page.waitForTimeout(350);
      await tapWithFeedback(page, page.getByText(mock.sessions[1].title, { exact: false }).first(), {
        touch,
        waitAfter: 700,
      });
      await page.waitForSelector('deck-permission-request', { timeout: 10_000 });
      await page.waitForTimeout(850);

      const allowLabel = mock.lang === 'zh-CN' ? '允许一次' : 'Allow once';
      await tapWithFeedback(page, page.locator('deck-permission-request button', { hasText: allowLabel }).first(), {
        touch,
        waitAfter: 400,
      });

      await page
        .getByText('origin/release/v1.1', { exact: false })
        .last()
        .waitFor({ state: 'visible', timeout: 10_000 });
      await page.waitForTimeout(1100);
    },
  },
  {
    id: 'review-diff',
    description: 'Open completed session, jump into Git changes, and inspect colorized diff',
    async run(page, mock, { touch }) {
      await page.waitForTimeout(350);
      await tapWithFeedback(page, page.getByText(mock.sessions[2].title, { exact: false }).first(), {
        touch,
        waitAfter: 650,
      });
      await page.waitForSelector('deck-session-timeline', { timeout: 10_000 });
      await page.waitForTimeout(450);

      await tapWithFeedback(
        page,
        page.locator('agentdeck-session-page button', { hasText: '~/workspace/agentdeck' }).first(),
        { touch, waitAfter: 600 },
      );
      await page.waitForSelector('deck-changes-page', { timeout: 10_000 });
      await page.waitForTimeout(500);

      await tapWithFeedback(
        page,
        page.locator('deck-changes-page').getByText('src/auth/refresh.ts', { exact: false }).first(),
        { touch, waitAfter: 750 },
      );
      await page.waitForSelector('gem-bind-diff2html', { timeout: 15_000 });
      await page.waitForTimeout(600);
      await smoothScroll(page, 'deck-changes-diff-page tap-page', 220, 18);
      await page.waitForTimeout(850);
    },
  },
  {
    id: 'switch-host-agent',
    description: 'Open connection picker from home header and switch host with auto-close',
    async run(page, mock, { touch }) {
      await page.waitForTimeout(550);
      const headerStatusBtn = page.locator('agentdeck-session-list-page header button').first();
      await tapWithFeedback(page, headerStatusBtn, { touch, waitAfter: 700 });
      const nextHost = mock.hosts[1];
      const hostItem = page.locator('deck-connection-picker').getByText(nextHost.hostname, { exact: false }).first();
      await hostItem.waitFor({ state: 'visible', timeout: 10_000 });
      await page.waitForTimeout(650);

      mock.setCurrentHost?.(nextHost.relayId);
      await tapWithFeedback(page, hostItem, { touch, waitAfter: 900 });
      await page.waitForTimeout(800);
    },
  },
  {
    id: 'scheduled-task',
    description: 'Open a scheduled task from home and inspect its schedule and run history',
    async run(page, mock, { touch }) {
      await page.waitForTimeout(550);
      await tapWithFeedback(
        page,
        page.locator('deck-task-group').getByText(mock.tasks[0].name, { exact: false }).first(),
        { touch, waitAfter: 750 },
      );
      await page.waitForSelector('deck-task-page', { timeout: 10_000 });
      await page.waitForTimeout(850);
      await smoothScroll(page, 'deck-task-page tap-page', 180, 16);
      await page.waitForTimeout(950);
    },
  },
];

async function main() {
  const args = parseArgs(process.argv);

  if (args.list) {
    console.log('Available video clips:');
    for (const clip of CLIPS) {
      console.log(`  - ${clip.id}: ${clip.description}`);
    }
    return;
  }

  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error(`Missing built frontend at ${distDir}. Run "pnpm --filter agentdeck build" first.`);
  }

  const selectedClips = args.clips ? CLIPS.filter((c) => args.clips.includes(c.id)) : CLIPS;
  if (!selectedClips.length) {
    throw new Error(`No matching clips found for --clip=${args.clips?.join(',')}. Use --list to inspect.`);
  }

  const { server, baseUrl } = await startStaticServer(distDir);
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [`--force-device-scale-factor=${args.scale}`],
  });

  const width = VIEWPORT.width * args.scale;
  const height = VIEWPORT.height * args.scale;

  try {
    for (const lang of args.langs) {
      for (const clip of selectedClips) {
        const mock = createVideoMockData(lang);
        const { context, page } = await openPreparedPage(browser, baseUrl, mock, {
          lang,
          theme: args.theme,
          scale: args.scale,
        });

        const frameDir = path.join(tmpDir, `${lang}-${args.theme}-${clip.id}`);
        const outputFile = path.join(outDir, lang, args.theme, `${clip.id}.mp4`);
        const recorder = await createRecorder(page, { frameDir, width, height, fps: args.fps });

        console.log(`Recording [${lang} / ${args.theme}] ${clip.id} (${width}x${height} @ ${args.fps}fps)...`);
        try {
          await recorder.start();
          await clip.run(page, mock, { touch: args.touch });
          const { frameCount, durationSec } = await recorder.stopAndEncode(outputFile);
          console.log(
            `  saved ${path.relative(repoRoot, outputFile)} (${durationSec.toFixed(1)}s, ${frameCount} captured frames)`,
          );
        } finally {
          await context.close();
        }
      }
    }
    console.log('Done! Output in:', outDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

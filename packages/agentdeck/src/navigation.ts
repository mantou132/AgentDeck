import { Browser } from '@mantou/tap-ui/elements/browser';
import { PhotoBrowser } from '@mantou/tap-ui/elements/photo-browser';
import { Sheet } from '@mantou/tap-ui/elements/sheet';
import { Stack, type TapStackElement } from '@mantou/tap-ui/elements/stack';
import { Toast } from '@mantou/tap-ui/elements/toast';
import { sleep } from '@mantou/tap-ui/lib/timer';
import { isTauri } from '@tauri-apps/api/core';
import { share } from '@vnidrop/tauri-plugin-share';
import { agentApi } from 'src/agent/transport';
import type { Attachment } from 'src/attachment/types';
import { i18n } from 'src/i18n';
import { getMimeType } from 'src/lib/file-preview';
import { parseMessageLink } from 'src/lib/links';
import { getBaseName } from 'src/lib/path';
import { PREVIEW_READY_MESSAGE, toPreviewUrl } from 'src/lib/preview';
import type { AgentDeckSessionPageElement } from 'src/pages/session';
import type { DeckTaskPageElement } from 'src/pages/task';
import { isSplitView } from 'src/state/layout';
import { icons } from 'src/styles/icons';
import { onWebProxyState, toWebproxyUrl } from 'tauri-plugin-webproxy-api';

export const openWebBrowser = async (url: string, title = '', stack?: TapStackElement) => {
  if (!isTauri()) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  let currentUrl = url;
  const result = Browser.open({
    src: toWebproxyUrl(url),
    title,
    stack,
    actions: [
      {
        label: i18n.get('browser.share'),
        handler: async () => {
          (navigator.canShare?.() ? navigator.share : share)({
            title: result.browser.title || title,
            url: currentUrl,
          });
        },
      },
      {
        label: i18n.get('global.copy'),
        handler: async () => {
          await navigator.clipboard.writeText(currentUrl);
          Toast.open('success', i18n.get('global.copied'));
        },
      },
    ],
  });
  await new Promise((res) => requestAnimationFrame(res));
  onWebProxyState(result.browser.contentWindow, (state) => {
    const url = new URL(state.url);
    if (!['https:', 'http:', 'webproxy:'].includes(url.protocol)) {
      // openExtraUri(url.href);
      return;
    }
    if (state.target === '_blank') {
      openWebBrowser(state.url, state.title, stack);
    } else {
      result.browser.title = state.title;
      result.browser.src = toWebproxyUrl(state.url);
      currentUrl = state.url;
    }
  });
  return result;
};

type PreviewOptions = {
  /** The page extends under a floating navbar */
  edgeToEdge?: boolean;
  /** No navbar, close with the edge swipe-back gesture */
  headerless?: boolean;
  stack?: TapStackElement;
};

/** Reads a host file and opens the system share sheet (or browser download outside Tauri). */
export const shareHostFile = async (path: string, cwd?: string) => {
  const name = getBaseName(path);
  const closeToast = Toast.open({ type: 'loading', content: i18n.get('file.preparing'), duration: Infinity });
  try {
    const chunks = await agentApi.readWholeRawFile(path, cwd);
    closeToast();
    const file = new File(chunks, name, { type: getMimeType(name) });
    if (isTauri()) {
      await share({ title: name, files: [file] });
    } else {
      // The extension has no share plugin; a regular browser download
      const url = URL.createObjectURL(file);
      Object.assign(document.createElement('a'), { href: url, download: name }).click();
      // Firefox drops the download if the URL is revoked right away
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  } catch (error) {
    closeToast();
    Toast.open('error', error instanceof Error ? error.message : String(error));
  }
};

const showPreviewLoading = () => {
  const closeToast = Toast.open({ type: 'loading', content: i18n.get('file.opening'), duration: 20_000 });
  const controller = new AbortController();
  const done = () => {
    controller.abort();
    closeToast();
  };
  window.addEventListener(
    'message',
    (event) => {
      if (event.data?.type === PREVIEW_READY_MESSAGE) done();
    },
    { signal: controller.signal },
  );
  return done;
};

export const openPreview = (path: string, { edgeToEdge, headerless, stack }: PreviewOptions = {}) => {
  const closeLoading = headerless ? showPreviewLoading() : undefined;
  const result = Browser.open({
    src: toPreviewUrl(path, edgeToEdge || headerless),
    floatheader: edgeToEdge,
    headerless,
    title: getBaseName(path),
    stack,
    actions: [
      {
        label: i18n.get('browser.share'),
        icon: icons.share,
        handler: () => shareHostFile(path),
      },
      {
        label: i18n.get('global.reload'),
        icon: icons.refresh,
        handler: () => {
          result.browser.reload();
        },
      },
    ],
  });
  if (closeLoading) result.finally(closeLoading);
  return result;
};

export const openScreen = (target: string) => {
  Stack.push({
    content: html`<deck-screen-page .target=${target}></deck-screen-page>`,
    gesture: true,
  });
};

export const openMap = (source: string) => {
  Stack.push({
    content: html`<deck-map-page .source=${source}></deck-map-page>`,
    gesture: true,
  });
};

export const openFileBrowser = (
  path: string,
  cwd: string,
  stack?: TapStackElement,
  options?: { replace?: boolean },
) => {
  (stack || Stack)[options?.replace ? 'replace' : 'push']({
    content: html`<deck-file-browser-page .path=${path} .cwd=${cwd}></deck-file-browser-page>`,
    gesture: true,
  });
};

export const openFileViewer = (path: string, cwd: string, line?: number, stack?: TapStackElement) => {
  (stack || Stack).push({
    content: html`<deck-file-viewer-page .path=${path} .cwd=${cwd} .line=${line}></deck-file-viewer-page>`,
    gesture: true,
  });
};

/** A host file attachment opens in the file viewer; others preview in a sheet. */
export const openAttachment = (attachment: Attachment, cwd: string) => {
  if (attachment.kind === 'file' && 'uri' in attachment) {
    // Matches how the daemon builds the uri and the agent reads it.
    openFileViewer(attachment.uri.slice('file://'.length), cwd);
    return;
  }
  Sheet.open({
    maskClosable: true,
    body: html`<deck-attachment-preview .attachment=${attachment}></deck-attachment-preview>`,
  });
};

/** Shows workspace changes when commit is omitted */
export const openChanges = (cwd: string, commit?: string) => {
  Stack.push({
    content: html`<deck-changes-page .cwd=${cwd} .commit=${commit}></deck-changes-page>`,
    gesture: true,
  });
};

export const openChangesDiff = (path: string, cwd: string, commit?: string) => {
  Stack.push({
    content: html`<deck-changes-diff-page .path=${path} .cwd=${cwd} .commit=${commit}></deck-changes-diff-page>`,
    gesture: true,
  });
};

export const openGitLog = (cwd: string) => {
  Stack.push({
    content: html`<deck-git-log-page .cwd=${cwd}></deck-git-log-page>`,
    gesture: true,
  });
};

export const openPath = async (path: string, cwd: string, line?: number, stack?: TapStackElement) => {
  if (path.endsWith('/') || path.endsWith('\\') || path === '.' || path === '..') {
    openFileBrowser(path, cwd, stack);
    return;
  }
  if (line) {
    openFileViewer(path, cwd, line, stack);
    return;
  }
  // Show for at least 500ms to avoid flickering on fast returns
  const closeToast = Toast.open({ type: 'loading', content: i18n.get('file.opening'), duration: Infinity });
  const [isDir] = await Promise.all([agentApi.isDirectory(path, cwd), sleep(500)]);
  closeToast();
  if (isDir) {
    openFileBrowser(path, cwd, stack);
  } else {
    openFileViewer(path, cwd, undefined, stack);
  }
};

/** Markdown image outside a link opens in the photo browser, swiping through the images of the same markdown. */
const openMessageImage = (event: MouseEvent) => {
  const [target] = event.composedPath();
  if (!(target instanceof HTMLImageElement) || target.closest('a')) return false;
  const root = target.getRootNode();
  if (!(root instanceof ShadowRoot) || root.host.localName !== 'gem-bind-marked') return false;
  const images = [...root.querySelectorAll('img')];
  PhotoBrowser.open({
    items: images.map((img) => ({ src: img.currentSrc || img.src, alt: img.alt, origin: img })),
    index: images.indexOf(target),
  });
  return true;
};

/** Returns whether a page was opened; images open in the photo browser above the current page and return `false`. */
export const openMessageLink = (event: MouseEvent, cwd: string) => {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (openMessageImage(event)) return false;
  const anchor = event
    .composedPath()
    .find((element): element is HTMLAnchorElement => element instanceof HTMLAnchorElement);
  const href = anchor?.getAttribute('href');
  if (!href || href.startsWith('#')) return false;
  event.preventDefault();
  const link = parseMessageLink(href);
  if (!link) return false;
  const stack = anchor ? Stack.getClosestStack(anchor) : undefined;
  if (link.type === 'web') {
    openWebBrowser(link.url, anchor?.textContent?.trim() || link.url, stack);
  } else {
    openPath(link.path, cwd, link.line, stack);
  }
  return true;
};

export const openSettings = () => {
  Stack.push({
    content: html`<deck-settings-page class="block h-full" .canGoBack=${true}></deck-settings-page>`,
    gesture: true,
  });
};

const sessionPage = (sessionId: string, prompt?: string) => html`
  <deck-session-page class="block h-full" .sessionId=${sessionId} .initialPrompt=${prompt}></deck-session-page>
`;

/** `prompt` is sent once the page opens, e.g. a new session started from an `agentdeck-session` card. */
export const openSession = (sessionId: string, options?: { replace?: boolean; keep?: number; prompt?: string }) => {
  const page = {
    animated: !(options?.replace && isSplitView()),
    content: sessionPage(sessionId, options?.prompt),
    gesture: true,
  };
  if (options?.replace) {
    Stack.replace(page, options.keep === undefined ? undefined : { keep: options.keep });
  } else {
    Stack.push(page);
  }
};

export const replaceSession = (sessionId: string) => {
  openSession(sessionId, { replace: true });
};

const getOpenPrimaryPage = () =>
  [
    ...(Stack.instance?.querySelectorAll<AgentDeckSessionPageElement | DeckTaskPageElement>(
      'deck-session-page, deck-task-page',
    ) ?? []),
  ].at(-1);

/** The topmost session page on the global Stack (unless covered by a task page), which may be covered by sub-pages opened from it. */
export const getOpenSessionId = () => {
  const page = getOpenPrimaryPage();
  return page?.localName === 'deck-session-page' ? (page as AgentDeckSessionPageElement).sessionId : undefined;
};

/** The visible session page, not a session covered by a settings, file or subagent page. */
export const getActiveSessionPage = () => {
  const page = getOpenPrimaryPage();
  return page?.localName === 'deck-session-page' && Stack.inCurrentStack(page) && !page.closest('[inert]')
    ? (page as AgentDeckSessionPageElement)
    : undefined;
};

/** Opens a session picked from the list; in the split view it takes over the content side instead of stacking. */
export const selectSession = (sessionId: string) => {
  if (!isSplitView() || (Stack.instance?.store.pages.length ?? 0) < 2) {
    openSession(sessionId);
    return;
  }
  if (getOpenSessionId() === sessionId) return;
  openSession(sessionId, { replace: true, keep: 1 });
};

/** A scheduled task: its runs, a run's permission request, and actions. */
export const openTask = (taskId: string, options?: { replace?: boolean; keep?: number }) => {
  const page = {
    animated: !(options?.replace && isSplitView()),
    content: html`<deck-task-page .taskId=${taskId}></deck-task-page>`,
    gesture: true,
  };
  if (options?.replace) {
    Stack.replace(page, options.keep === undefined ? undefined : { keep: options.keep });
  } else {
    Stack.push(page);
  }
};

/** The topmost task page on the global Stack (unless covered by a session page), which may be covered by sub-pages opened from it. */
export const getOpenTaskId = () => {
  const page = getOpenPrimaryPage();
  return page?.localName === 'deck-task-page' ? (page as DeckTaskPageElement).taskId : undefined;
};

/** Opens a task picked from the list; in the split view it takes over the content side instead of stacking. */
export const selectTask = (taskId: string) => {
  if (!isSplitView() || (Stack.instance?.store.pages.length ?? 0) < 2) {
    openTask(taskId);
    return;
  }
  if (getOpenTaskId() === taskId) return;
  openTask(taskId, { replace: true, keep: 1 });
};

/** Read-only view of subagent `subagentId` of session `sessionId`: it can only be watched and, when allowed, stopped. */
export const openSubagent = (sessionId: string, subagentId: string) => {
  Stack.push({
    animated: true,
    content: html`<deck-subagent-page
      class="block h-full"
      .sessionId=${sessionId}
      .subagentId=${subagentId}
    ></deck-subagent-page>`,
    gesture: true,
  });
};

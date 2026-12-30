import type { TapCodeBlockElement } from '@mantou/tap-ui/elements/code-block';
import type { TapPageElement } from '@mantou/tap-ui/elements/page';
import { Stack } from '@mantou/tap-ui/elements/stack';
import type { RemoteFile } from 'src/agent/api';
import { agentApi } from 'src/agent/transport';
import { i18n } from 'src/i18n';
import { getCodeLang, getMediaKind, getMimeType, isSmallTextFile, type MediaKind } from 'src/lib/file-preview';
import { fileViewerMarkdownStyle, unfoldedMarkdownExtensions } from 'src/lib/markdown';
import { getBaseName, getDirName } from 'src/lib/path';
import { previewSupported, toPreviewUrl } from 'src/lib/preview';
import { openFileBrowser, openMessageLink, shareHostFile } from 'src/navigation';
import { invalidatePreviewCache, syncPreviewFile } from 'src/state/preview';
import { icons } from 'src/styles/icons';
import { agentDeckTheme, pageStyle } from 'src/styles/theme';

type LoadedMedia = {
  kind: MediaKind;
  path: string;
  url: string;
};

const mediaErrorMessage = (error: MediaError) => {
  if (error.message) return error.message;
  switch (error.code) {
    case error.MEDIA_ERR_NETWORK:
      return 'Network error';
    case error.MEDIA_ERR_DECODE:
      return 'Unable to decode media';
    default:
      return 'Unsupported media format';
  }
};

const style = css`
  mark {
    background: ${agentDeckTheme.primarySoftColor};
    color: inherit;
    scroll-margin-inline-start: 1rem;
  }
`;

@customElement('deck-file-viewer-page')
@adoptedStyle(pageStyle)
@adoptedStyle(style)
export class DeckFileViewerPageElement extends GemElement {
  @property path = '';
  @property cwd = '';
  @property line?: number;

  #state = createState({
    file: undefined as RemoteFile | undefined,
    media: undefined as LoadedMedia | undefined,
    imageUrl: '',
    loading: true,
    error: '',
    revision: 0,
    source: false,
    entered: false,
  });
  #pageRef = createRef<TapPageElement>();
  #lineRef = createRef<HTMLElement>();
  #codeBlockRef = createRef<TapCodeBlockElement>();
  #mediaRef = createRef<HTMLMediaElement>();

  // Relative images resolve against the host file's directory.
  get #markdownExtensions() {
    return unfoldedMarkdownExtensions(this.#state.file ? getDirName(this.#state.file.path) || '/' : undefined);
  }

  @effect((i) => [i.path, i.cwd, i.#state.revision])
  #read = () => {
    let active = true;
    let objectUrl = '';
    const mediaKind = getMediaKind(this.path);
    this.#state({
      file: undefined,
      media: undefined,
      imageUrl: '',
      loading: true,
      error: '',
      source: Boolean(this.line),
    });
    const onError = (error: unknown) => {
      if (!active) return;
      const message = error instanceof Error ? error.message : String(error);
      this.#state({ loading: false, error: message });
    };
    if (mediaKind) {
      const isRetry = this.#state.revision > 0;
      // A 1-byte range validates the file and resolves its canonical host path without hitting the 8 MiB whole-file cap;
      // the preview protocol then streams chunks by HTTP Range. Without that protocol, fall back to a Blob URL.
      agentApi.readRawFile(this.path, previewSupported ? [0, 1] : undefined, this.cwd).then((raw) => {
        if (!active) return;
        let url: string;
        if (previewSupported) {
          if (isRetry) {
            invalidatePreviewCache(raw.path);
          } else {
            syncPreviewFile(raw.path, raw.size, raw.mtime);
          }
          url = toPreviewUrl(raw.path);
        } else {
          objectUrl = URL.createObjectURL(new Blob([raw.data], { type: getMimeType(raw.path) }));
          url = objectUrl;
        }
        this.#state({ media: { kind: mediaKind, path: raw.path, url }, loading: false });
      }, onError);
    } else {
      agentApi.readFile(this.path, this.cwd).then((file) => {
        if (!active) return;
        if (file.type === 'image') objectUrl = URL.createObjectURL(new Blob([file.data], { type: file.mimeType }));
        this.#state({ file, imageUrl: objectUrl, loading: false });
      }, onError);
    }
    return () => {
      active = false;
      this.#mediaRef.value?.pause();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  };

  @effect((i) => [i.line])
  #watchLine = () => {
    if (this.line && !this.#state.source) {
      this.#state({ source: true });
    }
  };

  @effect((i) => [i.#state.file, i.#state.source, i.#state.entered, i.line])
  #scrollToLine = () => {
    if (!this.line) return;
    requestAnimationFrame(() => {
      const lineEl =
        this.#codeBlockRef.value?.shadowRoot?.querySelector<HTMLElement>('.gem-highlight') || this.#lineRef.value;
      const scroller = this.#pageRef.value?.scrollElement;
      if (!lineEl || !scroller) return;

      // scrollIntoView can also scroll the wide layout's header out of view.
      const { scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(scroller);
      const center = (scroller.clientHeight + parseFloat(scrollPaddingTop) - parseFloat(scrollPaddingBottom)) / 2;
      const line = lineEl.getBoundingClientRect();
      scroller.scrollBy({ top: line.top + line.height / 2 - scroller.getBoundingClientRect().top - center });
    });
  };

  /** Hands the file to the system share sheet, where it can be saved to Files or the device; works for binaries like PDFs that the viewer can't show. */
  #share = (path: string) => shareHostFile(path, this.cwd);

  #onMediaError = (event: Event) => {
    const mediaError = (event.currentTarget as HTMLMediaElement | null)?.error;
    if (!mediaError || mediaError.code === mediaError.MEDIA_ERR_ABORTED) return;
    this.#state({ error: mediaErrorMessage(mediaError) });
  };

  #renderText = (text: string) => {
    if (!this.line || this.line < 1) return text;
    let start = 0;
    for (let i = 1; i < this.line; i++) {
      const next = text.indexOf('\n', start);
      if (next === -1) return text;
      start = next + 1;
    }
    const nextNewline = text.indexOf('\n', start);
    const end = nextNewline === -1 ? text.length : nextNewline;
    const before = text.slice(0, start);
    const current = text.slice(start, end);
    const after = text.slice(end);
    return html`${before}<mark ${this.#lineRef}>${current || ' '}</mark>${after}`;
  };

  @template()
  #render = () => {
    const { file, media, loading, error, source, entered } = this.#state;
    const path = file?.path || media?.path || this.path;
    const name = getBaseName(path);
    const markdown = file?.type === 'text' && /\.(md|markdown)$/i.test(path);
    const isText = file?.type === 'text';
    const text = isText ? file.text : '';
    const isSmall = isSmallTextFile(text);

    return html`
      <tap-page ${this.#pageRef} class="bg-bg text-text" .trackVisibility=${false} @full-show=${() => this.#state({ entered: true })}>
        <tap-navbar slot="header" title=${name} back default-back>
          <button
            v-if=${markdown}
            slot="right"
            type="button"
            class="min-h-11 cursor-pointer border-0 bg-transparent px-3 text-sm font-semibold text-highlight"
            @click=${() => this.#state({ source: !source })}
          >${i18n.get(source ? 'file.preview' : 'file.source')}</button>
          <tap-use
            v-if=${!loading}
            slot="right"
            role="button"
            title=${i18n.get('browser.share')}
            aria-label=${i18n.get('browser.share')}
            .element=${icons.share}
            @click=${() => this.#share(path)}
          ></tap-use>
        </tap-navbar>
        <deck-file-path
          slot="header"
          class="border-b border-border-strong bg-bg-light/75 px-4 py-2 font-mono text-xs text-describe backdrop-blur-lg"
          path=${path}
        ></deck-file-path>
        <main class="flex min-h-full flex-col">
          <!-- Highlighting and markdown wait for the Stack enter animation -->
          <deck-loading v-if=${loading || !entered} label=${i18n.get('file.loading')}></deck-loading>
          <deck-error
            v-else-if=${error}
            heading=${i18n.get('file.failed')}
            error=${error}
            .actions=${html`
              <button
                class="min-h-11 cursor-pointer rounded-xl border border-border bg-bg-light px-5 text-sm font-semibold text-text active:scale-[0.98]"
                @click=${() => openFileBrowser('.', this.cwd, Stack.getClosestStack(this), { replace: true })}
              >
                ${i18n.get('file.browseProject')}
              </button>
            `}
            @retry=${() => this.#state({ revision: this.#state.revision + 1 })}
          ></deck-error>
          <div v-else-if=${file?.type === 'image'} class="grid min-h-60 place-items-center p-4">
            <img class="max-w-full rounded-xl object-contain" src=${this.#state.imageUrl} alt=${name} />
          </div>
          <div v-else-if=${Boolean(media)} class="grid flex-1 place-items-center p-4">
            ${
              media?.kind === 'video'
                ? html`
                    <video
                      ${this.#mediaRef}
                      class="max-h-[75dvh] max-w-full rounded-xl bg-black"
                      src=${media.url}
                      controls
                      playsinline
                      preload="none"
                      @error=${this.#onMediaError}
                    ></video>
                  `
                : media?.kind === 'audio'
                  ? html`
                      <audio
                        ${this.#mediaRef}
                        class="w-full max-w-md"
                        src=${media.url}
                        controls
                        preload="none"
                        @error=${this.#onMediaError}
                      ></audio>
                    `
                  : null
            }
          </div>
          <gem-bind-marked
            v-else-if=${markdown && !source}
            class="select-text mx-auto box-border block w-full max-w-[760px] p-5"
            .mdStyle=${fileViewerMarkdownStyle}
            .extensions=${this.#markdownExtensions}
            @click=${(event: MouseEvent) => openMessageLink(event, getDirName(path) || '/')}
          >${text}</gem-bind-marked>
          <tap-code-block
            v-else-if=${isText && isSmall}
            ${this.#codeBlockRef}
            class="select-text m-0 grid grow w-full grid-rows-1 text-sm bg-transparent rounded-none"
            codelang=${getCodeLang(path)}
            highlight=${this.line ? String(this.line) : ''}
          >${text}</tap-code-block>
          <pre v-else class="select-text overflow-auto m-0 w-full p-4 font-mono text-sm leading-relaxed text-text" tabindex="0">${isText ? this.#renderText(text) : ''}</pre>
        </main>
        <footer slot="footer"></footer>
      </tap-page>
    `;
  };
}

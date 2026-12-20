import type { CarouselItem } from '@mantou/tap-ui/elements/carousel';
import { Sheet } from '@mantou/tap-ui/elements/sheet';
import { Toast } from '@mantou/tap-ui/elements/toast';
import { assetUrl } from 'src/config';
import { i18n } from 'src/i18n';
import { displayPath, getDirName } from 'src/lib/path';
import { isAndroidApp, isMobileApp } from 'src/lib/platform';
import { isAbsoluteHostPath, previewSupported, toPreviewUrl } from 'src/lib/preview';
import { getOpenSessionId, openPreview } from 'src/navigation';
import { type AppManifest, pinSavedApp, readAppManifest, saveApp, savedAppsStore } from 'src/state/saved-apps';
import { getSession } from 'src/state/sessions';
import { hostHome } from 'src/state/store';
import { icons } from 'src/styles/icons';
import { agentDeckTheme } from 'src/styles/theme';

const style = css`
  :host {
    display: flex;
    align-items: center;
    box-sizing: border-box;
    overflow: hidden;
  }
  button {
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  button:not(:disabled):active {
    background: color-mix(in srgb, currentColor 5%, transparent);
  }
  .main {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
    padding: 0.75rem;
    text-align: start;
  }
  .icon {
    flex-shrink: 0;
    width: 2.25rem;
    height: 2.25rem;
    border-radius: 22%;
  }
  tap-use {
    flex-shrink: 0;
    box-sizing: border-box;
    width: 2.25rem;
    height: 2.25rem;
    padding: 0.375rem;
    color: ${agentDeckTheme.primaryColor};
  }
  .text {
    flex: 1;
    min-width: 0;
  }
  .name {
    overflow: hidden;
    color: ${agentDeckTheme.highlightColor};
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dir {
    overflow: hidden;
    color: ${agentDeckTheme.describeColor};
    font-family: ${agentDeckTheme.codeFont};
    font-size: ${agentDeckTheme.fontSizeXs};
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .action {
    flex-shrink: 0;
    color: ${agentDeckTheme.primaryStrongColor};
    font-size: ${agentDeckTheme.fontSizeXs};
    font-weight: 600;
  }
  button.action {
    align-self: stretch;
    padding: 0 0.75rem;
  }
`;

/** Body of an `agentdeck-app` fenced block: the `index.html` of an app built with the host's `app` skill. */
@customElement('deck-app')
@adoptedStyle(style)
@connectStore(savedAppsStore)
@shadow()
export class DeckAppElement extends GemElement {
  @attribute path: string;

  #state = createState({ manifest: undefined as AppManifest | undefined, iconFailed: false, saving: false });

  get #entry() {
    return this.path.trim();
  }

  get #dir() {
    return getDirName(this.#entry);
  }

  get #usable() {
    return previewSupported && isAbsoluteHostPath(this.#entry);
  }

  // Shows the app's own name; the directory name stands in when the host can't be read.
  @effect((i) => [i.path])
  #readManifest = async () => {
    this.#state({ iconFailed: false });
    if (!this.#usable) return;
    try {
      this.#state({ manifest: await readAppManifest(this.#entry) });
    } catch (error) {
      console.warn('App manifest unavailable:', this.#entry, error);
    }
  };

  get #saved() {
    const { manifest } = this.#state;
    return !!manifest && savedAppsStore.apps.some(({ id }) => id === manifest.id);
  }

  get #widgetGuideItems(): CarouselItem[] {
    return [
      {
        title: i18n.get('app.widgetGuide.step1Title'),
        description: i18n.get('app.widgetGuide.step1Desc'),
        image: 'step-1.jpeg',
      },
      {
        title: i18n.get('app.widgetGuide.step2Title'),
        description: i18n.get('app.widgetGuide.step2Desc'),
        image: 'step-2.jpeg',
      },
    ].map(({ title, description, image }) => ({
      label: title,
      content: html`
        <div class="text-center bg-bg">
          <img
            class="mx-auto block h-[clamp(128px,24dvh,220px)] w-auto max-w-full rounded-xl object-contain mix-blend-multiply dark:mix-blend-normal"
            src=${assetUrl(`/ios-add-widget-guide/${image}`)}
            alt=""
            width="1170"
            height="877"
            draggable="false"
          />
          <h3 class="mt-5 mb-2 font-display text-xl font-semibold text-highlight">${title}</h3>
          <p class="mx-auto my-0 max-w-80 text-sm leading-relaxed text-describe">${description}</p>
        </div>
      `,
    }));
  }

  #openWidgetGuide = () => {
    const result = Sheet.open({
      maskClosable: true,
      body: html`
        <tap-carousel
          class="mt-5"
          label=${i18n.get('app.widgetGuideTitle')}
          .items=${this.#widgetGuideItems}
        ></tap-carousel>
        <button
          type="button"
          class="mt-5 h-12 w-full cursor-pointer rounded-xl border-0 bg-primary text-sm font-semibold text-white transition-transform active:scale-[0.985]"
          @click=${() => result.sheet.close(null)}
        >
          ${i18n.get('relayGuide.gotIt')}
        </button>
      `,
    });
  };

  // A first save then asks the Android launcher to pin it; iOS can't add to the home screen, so it points to the
  // widget. Saving again only replaces the copy, which its home screen entry keeps opening.
  #save = async () => {
    const update = this.#saved;
    this.#state({ saving: true });
    const closeToast = Toast.open({ type: 'loading', content: i18n.get('app.saving'), duration: Infinity });
    try {
      const openSessionId = getOpenSessionId();
      const manifest = await saveApp(this.#entry, openSessionId ? getSession(openSessionId)?.agent : undefined);
      closeToast();
      if (update) {
        Toast.open('success', i18n.get('app.updated'));
      } else if (isAndroidApp) {
        await pinSavedApp(manifest);
      } else {
        this.#openWidgetGuide();
      }
    } catch (error) {
      closeToast();
      Toast.open('error', error instanceof Error ? error.message : String(error));
    } finally {
      this.#state({ saving: false });
    }
  };

  @template()
  #render = () => {
    const { manifest, iconFailed, saving } = this.#state;
    // `<app>/dist/index.html`
    const [dirName, parent] = this.#dir.split(/[\\/]/).reverse();
    // The card previews the app; on the phone, the one button saves it there.
    return html`
      <button
        class="main"
        type="button"
        ?disabled=${!this.#usable}
        @click=${() => openPreview(this.#entry, { headerless: true })}
      >
        <img
          v-if=${isMobileApp && this.#usable && !iconFailed}
          class="icon"
          alt=""
          src=${isMobileApp && this.#usable ? toPreviewUrl(`${this.#dir}/icon.svg`) : ''}
          @error=${() => this.#state({ iconFailed: true })}
        />
        <tap-use v-else .element=${icons.code}></tap-use>
        <div class="text">
          <div class="name">${manifest?.name || (dirName === 'dist' ? parent : dirName)}</div>
          <div class="dir">${displayPath(this.#entry, hostHome())}</div>
        </div>
        <span v-if=${!isMobileApp && this.#usable} class="action">${i18n.get('app.preview')}</span>
      </button>
      <button v-if=${isMobileApp} class="action" type="button" ?disabled=${!this.#usable || saving} @click=${this.#save}>
        ${i18n.get(this.#saved ? 'app.update' : 'app.save')}
      </button>
    `;
  };
}

import { displayPath, getBaseName } from 'src/lib/path';
import { hostHome } from 'src/state/store';
import { pageStyle } from 'src/styles/theme';

@customElement('deck-file-browser-page')
@adoptedStyle(pageStyle)
export class DeckFileBrowserPageElement extends GemElement {
  @property path = '';
  @property cwd = '';

  #state = createState({ currentPath: '', entered: false });

  #title = () => {
    const p = this.#state.currentPath || this.path;
    if (displayPath(p, hostHome()) === '~') return '~';
    return getBaseName(p) || '/';
  };

  @template()
  #render = () => html`
    <tap-page class="bg-bg text-text" .trackVisibility=${false} @full-show=${() => this.#state({ entered: true })}>
      <tap-navbar slot="header" title=${this.#title()} back default-back></tap-navbar>
      <main class="h-full overflow-hidden p-4">
        <deck-file-browser
          ?deferred=${!this.#state.entered}
          .path=${this.path}
          .cwd=${this.cwd}
          @change=${(e: CustomEvent<string>) => this.#state({ currentPath: e.detail })}
        ></deck-file-browser>
      </main>
      <footer slot="footer"></footer>
    </tap-page>
  `;
}

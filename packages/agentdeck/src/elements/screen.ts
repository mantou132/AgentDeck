import { i18n } from 'src/i18n';
import { captureScreen, errorMessage, parseTarget, screenStore, targetName } from 'src/lib/screen';
import { openScreen } from 'src/navigation';
import { icons } from 'src/styles/icons';
import { agentDeckTheme } from 'src/styles/theme';

const cardStyle = css`
  :host {
    display: block;
    box-sizing: border-box;
    overflow: hidden;
  }
  .card {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    width: 100%;
    height: 12rem;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .shot {
    width: 100%;
    height: 0;
    flex: 1;
    object-fit: cover;
    object-position: top;
  }
  .placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    flex: 1;
    color: ${agentDeckTheme.describeColor};
    font-size: ${agentDeckTheme.fontSizeXs};
  }
  .placeholder tap-use {
    width: 1.25rem;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.625rem 0.75rem;
    border-top: ${agentDeckTheme.borderWidth} solid ${agentDeckTheme.borderColor};
    background: ${agentDeckTheme.lightBackgroundColor};
  }
  .bar tap-use {
    flex-shrink: 0;
    width: 1.5rem;
    color: ${agentDeckTheme.primaryColor};
  }
  .text {
    flex: 1;
    min-width: 0;
  }
  .name,
  .id {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name {
    color: ${agentDeckTheme.highlightColor};
    font-weight: 600;
  }
  .id {
    color: ${agentDeckTheme.describeColor};
    font-family: ${agentDeckTheme.codeFont};
    font-size: ${agentDeckTheme.fontSizeXs};
  }
  .open {
    flex-shrink: 0;
    color: ${agentDeckTheme.primaryStrongColor};
    font-size: ${agentDeckTheme.fontSizeXs};
    font-weight: 600;
  }
`;

/** Body of an `agentdeck-screen` fenced block: a screen target, as taught by the host's screen skill. */
@customElement('deck-screen')
@adoptedStyle(cardStyle)
@connectStore(screenStore)
@shadow()
export class DeckScreenElement extends GemElement {
  @attribute target: string;

  #state = createState({ error: '' });

  get #target() {
    return this.target.trim();
  }

  // One frame as the background, captured once the card scrolls into view.
  @effect(() => [])
  #observe = () => {
    const observer = new IntersectionObserver(async ([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      try {
        await captureScreen(this.#target, this.clientWidth || 320);
      } catch (error) {
        this.#state({ error: errorMessage(error) });
      }
    });
    observer.observe(this);
    return () => observer.disconnect();
  };

  @template()
  #render = () => {
    const target = this.#target;
    const shot = screenStore.shots[target];
    const { kind, id } = parseTarget(target);
    const subtitle = shot?.frame.kind === 'browser' ? shot.frame.url : id;
    return html`
      <button class="card" type="button" title=${this.#state.error} @click=${() => openScreen(target)}>
        <img v-if=${!!shot} class="shot" src=${shot?.src} alt="" />
        <div v-else class="placeholder">
          <tap-use v-if=${!this.#state.error} .element=${icons.loading}></tap-use>
          ${this.#state.error ? i18n.get('screen.unavailable') : i18n.get('screen.loading')}
        </div>
        <div class="bar">
          <tap-use .element=${kind === 'browser' ? icons.globe : icons.smartphone}></tap-use>
          <div class="text">
            <div class="name">${targetName(target, shot)}</div>
            <div class="id">${subtitle}</div>
          </div>
          <span class="open">${i18n.get('screen.open')}</span>
        </div>
      </button>
    `;
  };
}

import { Stack } from '@mantou/tap-ui/elements/stack';
import { setSound, store } from '../store';

/** Root screen of the Stack. Replace with a title, mode picker, or live board that fits your game. */
@customElement('game-home')
@connectStore(store)
export class GameHomeElement extends GemElement {
  #play = () => Stack.push({ content: html`<game-play></game-play>` });

  @template()
  #render = () => html`
    <tap-page class="bg-bg text-text">
      <div
        class="relative flex h-full flex-col items-center justify-center gap-6 overflow-hidden px-8 pt-[var(--safe-area-inset-top,env(safe-area-inset-top,0px))] pb-[var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px))]"
      >
        <h1 class="text-6xl font-black tracking-tight text-highlight">Catch</h1>
        <p class="text-sm tracking-widest text-describe uppercase">Best ${store.best}</p>
        <tap-button class="mt-4 w-full max-w-64 text-lg" @click=${this.#play}>Play</tap-button>
        <tap-cell-group
          class="w-full max-w-64"
          .items=${[{ label: 'Sound', checked: store.sound, onChange: () => setSound(!store.sound) }]}
        ></tap-cell-group>
      </div>
    </tap-page>
  `;
}

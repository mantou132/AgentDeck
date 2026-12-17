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
        class="safe-p relative flex h-full flex-col items-center justify-center gap-6 overflow-hidden px-8 landscape:flex-row landscape:gap-12"
      >
        <div class="flex flex-col items-center gap-2">
          <h1 class="text-6xl font-black tracking-tight text-highlight">Catch</h1>
          <p class="text-sm tracking-widest text-describe uppercase">Best ${store.best}</p>
        </div>
        <div class="flex w-full max-w-64 flex-col items-center gap-4">
          <tap-button class="w-full text-lg" @click=${this.#play}>Play</tap-button>
          <tap-cell-group
            class="w-full"
            .items=${[{ label: 'Sound', checked: store.sound, onChange: () => setSound(!store.sound) }]}
          ></tap-cell-group>
        </div>
      </div>
    </tap-page>
  `;
}

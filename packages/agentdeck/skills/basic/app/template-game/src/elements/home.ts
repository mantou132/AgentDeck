import { Stack } from '@mantou/tap-ui/elements/stack';
import { setSound, store } from '../store';

/** Title screen: the root page of the Stack. Full-bleed gradient, no navbar. */
@customElement('game-home')
@connectStore(store)
export class GameHomeElement extends GemElement {
  #play = () => Stack.push({ content: html`<game-play></game-play>` });

  @template()
  #render = () => html`
    <tap-page class="bg-game text-text">
      <div
        class="relative flex h-full flex-col items-center justify-center gap-6 overflow-hidden px-8 pt-[var(--safe-area-inset-top,env(safe-area-inset-top,0px))] pb-[var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px))]"
      >
        <div class="orb -top-10 -left-16 size-64 bg-[#7c5cff]"></div>
        <div class="orb -right-20 bottom-10 size-72 bg-[#22d3ee]" style="animation-delay: -4s"></div>
        <h1 class="text-grad relative text-7xl font-black tracking-tight drop-shadow-[0_0_24px_rgb(124_92_255/0.6)]">Catch</h1>
        <p class="relative text-sm tracking-widest text-describe uppercase">Best ${store.best}</p>
        <tap-button class="relative mt-4 w-full max-w-64 text-lg" @click=${this.#play}>Play</tap-button>
        <tap-cell-group
          class="relative w-full max-w-64"
          .items=${[{ label: 'Sound', checked: store.sound, onChange: () => setSound(!store.sound) }]}
        ></tap-cell-group>
      </div>
    </tap-page>
  `;
}

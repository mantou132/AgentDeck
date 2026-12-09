export type PanelAction = { label: string; primary?: boolean; run: () => void };

/** Body of a modal sheet (pause, game over): a few lines of text and the buttons below them. */
@customElement('game-panel')
export class GamePanelElement extends GemElement {
  @property lines: string[] = [];
  @property actions: PanelAction[] = [];

  @template()
  #render = () => html`
    <div class="flex flex-col gap-3 py-2">
      ${this.lines.map((line) => html`<p class="text-center text-describe">${line}</p>`)}
      ${this.actions.map(
        (action) => html`
          <tap-button type=${action.primary ? 'solid' : 'reverse'} @click=${action.run}>${action.label}</tap-button>
        `,
      )}
    </div>
  `;
}

import { Stack } from '@mantou/tap-ui/elements/stack';
import { icons } from '@mantou/tap-ui/lib/icons';
import { beep, thud, tick } from '../feedback';
import { createGame, isOver, ORB_R, PADDLE, stepGame, WIDTH } from '../model/game';
import { openSheet, sheetStore } from '../sheet';
import { type StageSize, startStage } from '../stage';
import { store, submitScore } from '../store';

/** The play field: a full-bleed canvas under a small HUD. Drag anywhere to move the paddle. */
@customElement('game-play')
export class GamePlayElement extends GemElement {
  #canvasRef = createRef<HTMLCanvasElement>();
  #game = createGame(640);
  // The HUD re-renders only when these change, not every frame
  #hud = createState({ score: 0, lives: 3 });

  #pause = () => {
    const close = openSheet({
      header: 'Paused',
      modal: true,
      body: html`<game-panel
        .actions=${[
          { label: 'Resume', primary: true, run: () => close() },
          {
            label: 'Home',
            run: () => {
              close();
              Stack.pop();
            },
          },
        ]}
      ></game-panel>`,
    });
  };

  #restart = () => {
    this.#game = createGame(this.#game.height);
    this.#hud({ score: 0, lives: 3 });
  };

  #finish = () => {
    const isBest = submitScore(this.#game.score);
    const close = openSheet({
      header: 'Game over',
      modal: true,
      body: html`<game-panel
        .lines=${[`Score ${this.#game.score}`, isBest ? 'New best!' : `Best ${store.best}`]}
        .actions=${[
          {
            label: 'Play again',
            primary: true,
            run: () => {
              close();
              this.#restart();
            },
          },
          {
            label: 'Home',
            run: () => {
              close();
              Stack.pop();
            },
          },
        ]}
      ></game-panel>`,
    });
  };

  #draw = (ctx: CanvasRenderingContext2D, { height }: StageSize) => {
    const { x, orbs } = this.#game;
    ctx.fillStyle = '#2563eb';
    ctx.beginPath();
    ctx.roundRect(x - PADDLE.w / 2, height - PADDLE.bottom, PADDLE.w, PADDLE.h, 7);
    ctx.fill();
    for (const orb of orbs) {
      ctx.fillStyle = orb.bad ? '#ef4444' : '#10b981';
      ctx.beginPath();
      ctx.arc(orb.x, orb.y, ORB_R, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  #update = (dt: number) => {
    const game = this.#game;
    if (isOver(game)) return;
    for (const event of stepGame(game, dt)) {
      if (event === 'catch') {
        beep(660);
        tick();
      } else {
        beep(180, 0.2);
        thud();
      }
    }
    if (game.score !== this.#hud.score || game.lives !== this.#hud.lives) {
      this.#hud({ score: game.score, lives: game.lives });
    }
    if (isOver(game)) this.#finish();
  };

  @mounted()
  #start = () =>
    startStage(this.#canvasRef.value as HTMLCanvasElement, {
      width: WIDTH,
      update: this.#update,
      draw: this.#draw,
      // Any open sheet (pause, game over) freezes the field
      paused: () => sheetStore.sheets.some((sheet) => sheet.open),
      onResize: ({ height }) => {
        this.#game.height = height;
      },
      onPointer: (_type, x) => {
        this.#game.x = Math.min(WIDTH - PADDLE.w / 2, Math.max(PADDLE.w / 2, x));
      },
    });

  @template()
  #render = () => html`
    <tap-page class="bg-bg text-highlight" floatheader disable-navigation>
      <tap-navbar slot="header" class="pointer-events-none px-4">
        <span slot="left" class="text-2xl font-bold tabular-nums">${this.#hud.score}</span>
        <span slot="title" class="text-xl text-primary">${'♥'.repeat(Math.max(0, this.#hud.lives))}</span>
        <tap-button
          slot="right"
          class="pointer-events-auto"
          round
          small
          type="reverse"
          .icon=${icons.menu}
          aria-label="Pause"
          @click=${this.#pause}
        ></tap-button>
      </tap-navbar>
      <canvas ${this.#canvasRef} class="block size-full touch-none"></canvas>
    </tap-page>
  `;
}

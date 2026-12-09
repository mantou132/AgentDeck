// Pure game logic, no DOM: easy to test with `node --test` and to tune without touching rendering.

/** The field is always 360 units wide; the height follows the screen aspect ratio. */
export const WIDTH = 360;
export const PADDLE = { w: 72, h: 14, bottom: 96 };
export const ORB_R = 12;

export type Orb = { x: number; y: number; vy: number; bad: boolean };

export type GameState = {
  height: number;
  /** Paddle center */
  x: number;
  orbs: Orb[];
  score: number;
  lives: number;
  time: number;
  cooldown: number;
};

export type GameEvent = 'catch' | 'bad' | 'miss';

export const createGame = (height: number): GameState => ({
  height,
  x: WIDTH / 2,
  orbs: [],
  score: 0,
  lives: 3,
  time: 0,
  cooldown: 0,
});

export const isOver = (state: GameState) => state.lives <= 0;

/** Advances `dt` seconds, mutating `state`; returns what happened, for sound and haptics. */
export const stepGame = (state: GameState, dt: number, random = Math.random): GameEvent[] => {
  const events: GameEvent[] = [];
  state.time += dt;
  state.cooldown -= dt;
  if (state.cooldown <= 0) {
    state.orbs.push({
      x: ORB_R + random() * (WIDTH - 2 * ORB_R),
      y: -ORB_R,
      vy: 140 + Math.min(state.time * 4, 200),
      bad: random() < 0.25,
    });
    state.cooldown = Math.max(0.35, 0.9 - state.time * 0.01);
  }
  const top = state.height - PADDLE.bottom;
  state.orbs = state.orbs.filter((orb) => {
    orb.y += orb.vy * dt;
    const caught =
      orb.y + ORB_R >= top && orb.y - ORB_R <= top + PADDLE.h && Math.abs(orb.x - state.x) <= PADDLE.w / 2 + ORB_R;
    if (caught) {
      if (orb.bad) {
        state.lives--;
        events.push('bad');
      } else {
        state.score++;
        events.push('catch');
      }
      return false;
    }
    if (orb.y - ORB_R > state.height) {
      if (!orb.bad) {
        state.lives--;
        events.push('miss');
      }
      return false;
    }
    return true;
  });
  return events;
};

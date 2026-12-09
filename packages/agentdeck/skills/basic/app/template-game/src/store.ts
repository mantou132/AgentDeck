const KEY = 'game';

const saved: { best?: number; sound?: boolean } = JSON.parse(localStorage.getItem(KEY) ?? '{}');

/** Persisted in `localStorage` under `game`; keep the keys compatible when changing it. */
export const store = createStore({ best: saved.best ?? 0, sound: saved.sound ?? true });

const save = () => localStorage.setItem(KEY, JSON.stringify({ best: store.best, sound: store.sound }));

export const setSound = (sound: boolean) => {
  store({ sound });
  save();
};

/** Records a finished run; returns whether it is a new best. */
export const submitScore = (score: number) => {
  if (score <= store.best) return false;
  store({ best: score });
  save();
  return true;
};

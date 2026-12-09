import { impactFeedback, notificationFeedback } from '@tauri-apps/plugin-haptics';
import { store } from './store';

let audio: AudioContext | undefined;

/** A short synthesized tone, so the game needs no audio files. Call from a user gesture at least once. */
export const beep = (freq: number, duration = 0.08) => {
  if (!store.sound) return;
  audio ??= new AudioContext();
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.15, audio.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + duration);
  osc.connect(gain).connect(audio.destination);
  osc.start();
  osc.stop(audio.currentTime + duration);
};

// Haptics only exist in the saved app on a phone; the calls reject in a browser
export const tick = () => impactFeedback('light').catch(() => {});
export const thud = () => notificationFeedback('error').catch(() => {});

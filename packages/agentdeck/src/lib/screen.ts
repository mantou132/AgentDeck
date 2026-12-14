import type { ScreenCapture, ScreenFrame } from 'src/agent/api';
import { agentApi } from 'src/agent/transport';
import { i18n } from 'src/i18n';

export type ScreenShot = ScreenCapture & { src?: string };
export type ScreenTap = { x: number; y: number };

const MAX_STREAM_DIM = 1200;

/** Latest frame per target, shared by the cards and the live page. */
export const screenStore = createStore({ shots: {} as Record<string, ScreenShot | undefined> });

export const setScreenFrame = (target: string, capture: ScreenCapture & { data: Uint8Array<ArrayBuffer> }) => {
  const { data, ...info } = capture;
  const previous = screenStore.shots[target];
  const src = URL.createObjectURL(new Blob([data], { type: 'image/jpeg' }));
  screenStore({ shots: { ...screenStore.shots, [target]: { ...info, src } } });
  if (previous?.src) {
    const oldSrc = previous.src;
    requestAnimationFrame(() => URL.revokeObjectURL(oldSrc));
  }
};

const sameFrame = (a: ScreenFrame, b: ScreenFrame) => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'browser' && b.kind === 'browser') {
    return a.title === b.title && a.url === b.url && a.mobile === b.mobile;
  }
  if (a.kind === 'phone' && b.kind === 'phone') {
    return a.cornerRadius === b.cornerRadius && JSON.stringify(a.cutouts) === JSON.stringify(b.cutouts);
  }
  return false;
};

export const sameCaptureMeta = (a?: ScreenCapture, b?: ScreenCapture) =>
  !!a && !!b && a.width === b.width && a.height === b.height && sameFrame(a.frame, b.frame);

export const streamBounds = () => {
  const scale = Math.min(devicePixelRatio || 1, 2);
  const maxSide = Math.min(Math.round(Math.max(innerWidth, innerHeight) * scale), MAX_STREAM_DIM);
  return { maxWidth: maxSide, maxHeight: maxSide };
};

export const captureScreen = async (target: string, maxWidth: number) => {
  const capture = await agentApi.captureScreen(target, Math.round(maxWidth * devicePixelRatio));
  setScreenFrame(target, capture);
};

export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const parseTarget = (target: string) => {
  const [kind, ...rest] = target.trim().split(':');
  return { kind, id: rest.join(':') };
};

export const targetName = (target: string, shot?: ScreenShot) => {
  if (shot?.frame.kind === 'browser') return shot.frame.title || shot.frame.url;
  const { kind } = parseTarget(target);
  if (kind === 'ios') return i18n.get('screen.ios');
  if (kind === 'android') return i18n.get('screen.android');
  return i18n.get('screen.browser');
};

export const supportsTap = (target: string) => {
  const { kind } = parseTarget(target);
  return kind === 'android' || kind === 'browser';
};

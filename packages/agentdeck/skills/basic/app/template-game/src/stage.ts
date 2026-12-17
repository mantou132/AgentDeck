export type StageSize = { width: number; height: number; landscape: boolean };

export type StageOptions = {
  /** Logical field width (or short-side baseline when `fit: 'contain'`); the other axis follows screen aspect ratio */
  width: number;
  /** Optional minimum logical height; when set in landscape, scales down so the field never clips vertically */
  minHeight?: number;
  /** Advances the game `dt` seconds (capped at 50 ms); not called while `paused()` */
  update: (dt: number) => void;
  /** Draws in logical units: `size.width` and `size.height` reflect the current orientation */
  draw: (ctx: CanvasRenderingContext2D, size: StageSize) => void;
  paused: () => boolean;
  /** Logical coordinates of the pointer */
  onPointer?: (type: 'down' | 'move' | 'up', x: number, y: number) => void;
  /** Called with the logical size at start and whenever the screen size or orientation changes */
  onResize?: (size: StageSize) => void;
};

/**
 * Sizes the canvas to the screen at device resolution, runs the frame loop and forwards pointer events in
 * logical units. Handles portrait and landscape rotation smoothly. Returns a cleanup function, for `@mounted`.
 */
export const startStage = (canvas: HTMLCanvasElement, options: StageOptions) => {
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  const size: StageSize = { width: options.width, height: 0, landscape: false };
  let scale = 1;

  const resize = () => {
    const cw = Math.max(1, canvas.clientWidth);
    const ch = Math.max(1, canvas.clientHeight);
    canvas.width = cw * devicePixelRatio;
    canvas.height = ch * devicePixelRatio;
    size.landscape = cw > ch;
    scale = canvas.width / options.width;
    size.width = options.width;
    size.height = canvas.height / scale;
    if (options.minHeight && size.height < options.minHeight) {
      scale = canvas.height / options.minHeight;
      size.height = options.minHeight;
      size.width = canvas.width / scale;
    }
    options.onResize?.(size);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();

  const point = (e: PointerEvent, type: 'down' | 'move' | 'up') => {
    const rect = canvas.getBoundingClientRect();
    options.onPointer?.(
      type,
      ((e.clientX - rect.left) / rect.width) * size.width,
      ((e.clientY - rect.top) / rect.height) * size.height,
    );
  };
  const down = (e: PointerEvent) => point(e, 'down');
  const move = (e: PointerEvent) => point(e, 'move');
  const up = (e: PointerEvent) => point(e, 'up');
  canvas.addEventListener('pointerdown', down);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', up);

  let last = performance.now();
  let frame = 0;
  const run = (now: number) => {
    frame = requestAnimationFrame(run);
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    if (!options.paused()) options.update(dt);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);
    options.draw(ctx, size);
  };
  frame = requestAnimationFrame(run);

  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    canvas.removeEventListener('pointerdown', down);
    canvas.removeEventListener('pointermove', move);
    canvas.removeEventListener('pointerup', up);
  };
};

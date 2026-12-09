export type StageSize = { width: number; height: number };

export type StageOptions = {
  /** Logical field width; the height follows the screen aspect ratio */
  width: number;
  /** Advances the game `dt` seconds (capped at 50 ms); not called while `paused()` */
  update: (dt: number) => void;
  /** Draws in logical units: `size.width` is `options.width` */
  draw: (ctx: CanvasRenderingContext2D, size: StageSize) => void;
  paused: () => boolean;
  /** Logical coordinates of the pointer */
  onPointer?: (type: 'down' | 'move' | 'up', x: number, y: number) => void;
  /** Called with the logical height at start and whenever the screen size changes */
  onResize?: (size: StageSize) => void;
};

/**
 * Sizes the canvas to the screen at device resolution, runs the frame loop and forwards pointer events in
 * logical units. Returns a cleanup function, for `@mounted`.
 */
export const startStage = (canvas: HTMLCanvasElement, options: StageOptions) => {
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  const size: StageSize = { width: options.width, height: 0 };
  let scale = 1;

  const resize = () => {
    canvas.width = canvas.clientWidth * devicePixelRatio;
    canvas.height = canvas.clientHeight * devicePixelRatio;
    scale = canvas.width / options.width;
    size.height = canvas.height / scale;
    options.onResize?.(size);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();

  const point = (e: PointerEvent, type: 'down' | 'move' | 'up') => {
    const rect = canvas.getBoundingClientRect();
    options.onPointer?.(
      type,
      ((e.clientX - rect.left) / rect.width) * options.width,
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

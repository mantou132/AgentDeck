import type { Emitter } from '@mantou/gem';
import { impactFeedback } from '@tauri-apps/plugin-haptics';

export type StickVector = {
  /** Normalized -1..1 */
  x: number;
  /** Normalized -1..1 (positive downward, matching screen/canvas coordinates) */
  y: number;
  /** 0..1 */
  magnitude: number;
  /** Radians (`Math.atan2(y, x)`) */
  angle: number;
  active: boolean;
};

export type VirtualPadAction = {
  id: string;
  label: string;
  /** Emphasized primary trigger button */
  primary?: boolean;
  /** Optional 0..1 readiness fill (1 = ready, < 1 = cooling down) */
  ready?: number;
  /** Optional accent color override */
  color?: string;
};

export type VirtualPadSnapshot = {
  move: StickVector;
  aim: StickVector;
  pressed: ReadonlySet<string>;
};

const ZERO_STICK = (): StickVector => ({ x: 0, y: 0, magnitude: 0, angle: 0, active: false });

const style = css`
  :host {
    position: fixed;
    inset: 0;
    z-index: 40;
    pointer-events: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
    touch-action: none;
    --pad-accent: var(--color-primary, #3fa35b);
    --pad-bg: rgb(15 23 30 / 0.34);
    --pad-border: rgb(255 255 255 / 0.24);
    --pad-text: #ffffff;
    --pad-safe-top: var(--safe-area-inset-top, env(safe-area-inset-top, 0px));
    --pad-safe-right: var(--safe-area-inset-right, env(safe-area-inset-right, 0px));
    --pad-safe-bottom: var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px));
    --pad-safe-left: var(--safe-area-inset-left, env(safe-area-inset-left, 0px));
  }

  .zone {
    position: absolute;
    bottom: 0;
    height: min(56vh, 360px);
    pointer-events: auto;
    touch-action: none;
  }

  .zone-left {
    left: var(--pad-safe-left);
    width: calc(48vw - var(--pad-safe-left));
    bottom: var(--pad-safe-bottom);
  }

  .zone-right {
    right: var(--pad-safe-right);
    width: calc(48vw - var(--pad-safe-right));
    bottom: var(--pad-safe-bottom);
  }

  .stick-base {
    position: absolute;
    width: 116px;
    height: 116px;
    margin-left: -58px;
    margin-top: -58px;
    border-radius: 999px;
    background: var(--pad-bg);
    border: 2px solid var(--pad-border);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    opacity: 0.42;
    transition: opacity 0.14s ease;
    pointer-events: none;
    box-shadow: inset 0 0 18px rgb(0 0 0 / 0.25);
  }

  .stick-base.active {
    opacity: 0.94;
    border-color: var(--pad-accent);
  }

  .stick-base.aim.active {
    border-color: #f59e0b;
  }

  .stick-knob {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 48px;
    height: 48px;
    margin-left: -24px;
    margin-top: -24px;
    border-radius: 999px;
    background: color-mix(in oklab, var(--pad-accent) 78%, white 22%);
    border: 2px solid rgb(255 255 255 / 0.65);
    box-shadow: 0 6px 16px rgb(0 0 0 / 0.35);
    will-change: transform;
  }

  .stick-base.aim .stick-knob {
    background: linear-gradient(135deg, #fbbf24, #f97316);
  }

  .stick-hint {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.12em;
    color: rgb(255 255 255 / 0.52);
    text-transform: uppercase;
  }

  .actions-cluster {
    position: absolute;
    right: calc(18px + var(--pad-safe-right));
    bottom: calc(22px + var(--pad-safe-bottom));
    display: flex;
    align-items: flex-end;
    gap: 12px;
    pointer-events: none;
  }

  .actions-cluster.above-aim {
    bottom: calc(168px + var(--pad-safe-bottom));
    right: calc(16px + var(--pad-safe-right));
    gap: 10px;
  }

  .action-btn {
    position: relative;
    width: 64px;
    height: 64px;
    border-radius: 999px;
    border: 2px solid var(--pad-border);
    background: var(--pad-bg);
    color: var(--pad-text);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    font-weight: 800;
    letter-spacing: 0.04em;
    pointer-events: auto;
    touch-action: none;
    box-shadow: 0 8px 20px rgb(0 0 0 / 0.3);
    transition: transform 0.08s ease, border-color 0.12s ease;
  }

  .action-btn.primary {
    width: 78px;
    height: 78px;
    font-size: 14px;
  }

  .action-btn.compact {
    width: 56px;
    height: 56px;
    font-size: 11px;
  }

  .action-btn.pressed {
    transform: scale(0.91);
    border-color: #ffffff;
  }

  .action-btn.cooling {
    opacity: 0.62;
  }

  .action-fill {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    background: var(--btn-accent, var(--pad-accent));
    opacity: 0.42;
    pointer-events: none;
    transition: height 0.08s linear;
  }

  .action-label {
    position: relative;
    z-index: 1;
    text-shadow: 0 1px 4px rgb(0 0 0 / 0.65);
  }

  @media (orientation: landscape) {
    .zone {
      height: min(74vh, 300px);
    }
    .zone-left {
      width: calc(40vw - var(--pad-safe-left));
    }
    .zone-right {
      width: calc(40vw - var(--pad-safe-right));
    }
    .stick-base {
      width: 106px;
      height: 106px;
      margin-left: -53px;
      margin-top: -53px;
    }
    .stick-knob {
      width: 44px;
      height: 44px;
      margin-left: -22px;
      margin-top: -22px;
    }
    .actions-cluster {
      right: calc(20px + var(--pad-safe-right));
      bottom: calc(18px + var(--pad-safe-bottom));
    }
    .actions-cluster.above-aim {
      bottom: calc(146px + var(--pad-safe-bottom));
      right: calc(18px + var(--pad-safe-right));
    }
  }
`;

const DEADZONE = 0.12;
const MAX_RADIUS = 44;

type StickInternal = {
  pointerId: number | null;
  originX: number;
  originY: number;
  vec: StickVector;
};

/**
 * Optional mobile touch controller for action/arcade games that need simultaneous
 * movement + aiming/action triggers. Auto-adapts to portrait & landscape with full
 * 4-side safe-area insets and isolated multi-touch pointerId tracking.
 *
 * Prefer direct touch (tap, drag, swipe) for puzzles, cards, and casual games.
 */
@customElement('kit-virtual-pad')
@shadow()
@adoptedStyle(style)
export class KitVirtualPadElement extends GemElement {
  /** 'floating' snaps the stick under the thumb; 'fixed' pins it in the corner */
  @attribute mode: 'floating' | 'fixed';
  /** 'buttons' shows action triggers on the right; 'twin-stick' adds a right aim/fire stick */
  @attribute rightMode: 'buttons' | 'twin-stick';
  /** 'free' analog, or '4way' / '8way' directional snapping */
  @attribute snap: 'free' | '4way' | '8way';
  /** Disable haptics when desired */
  @boolattribute noHaptics: boolean;

  /** Action buttons rendered on the right side (or above the right stick in twin-stick mode) */
  @property actions?: VirtualPadAction[];

  @emitter move: Emitter<StickVector>;
  @emitter aim: Emitter<StickVector>;
  @emitter actiondown: Emitter<string>;
  @emitter actionup: Emitter<string>;

  #leftZoneRef = createRef<HTMLDivElement>();
  #leftBaseRef = createRef<HTMLDivElement>();
  #leftKnobRef = createRef<HTMLDivElement>();
  #rightZoneRef = createRef<HTMLDivElement>();
  #rightBaseRef = createRef<HTMLDivElement>();
  #rightKnobRef = createRef<HTMLDivElement>();

  #left: StickInternal = { pointerId: null, originX: 0, originY: 0, vec: ZERO_STICK() };
  #right: StickInternal = { pointerId: null, originX: 0, originY: 0, vec: ZERO_STICK() };
  #pressed = new Set<string>();
  #btnPointers = new Map<number, string>();

  /** Live zero-allocation input snapshot readable inside `requestAnimationFrame` loops */
  get input(): VirtualPadSnapshot {
    return {
      move: this.#left.vec,
      aim: this.#right.vec,
      pressed: this.#pressed,
    };
  }

  get #isTwinStick() {
    return this.rightMode === 'twin-stick';
  }

  get #isFixed() {
    return this.mode === 'fixed';
  }

  #haptic = () => {
    if (!this.noHaptics) impactFeedback('light').catch(() => {});
  };

  #applySnap(nx: number, ny: number, mag: number): { x: number; y: number; angle: number } {
    let angle = Math.atan2(ny, nx);
    if (this.snap === '4way') {
      angle = Math.round(angle / (Math.PI / 2)) * (Math.PI / 2);
      return { x: Math.cos(angle) * mag, y: Math.sin(angle) * mag, angle };
    }
    if (this.snap === '8way') {
      angle = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
      return { x: Math.cos(angle) * mag, y: Math.sin(angle) * mag, angle };
    }
    return { x: nx, y: ny, angle };
  }

  #placeDefaultSticks = () => {
    const place = (zone: HTMLDivElement | undefined, base: HTMLDivElement | undefined, isRight: boolean) => {
      if (!zone || !base) return;
      const rect = zone.getBoundingClientRect();
      const x = isRight ? rect.width - 82 : 82;
      const y = rect.height - 82;
      base.style.left = `${x}px`;
      base.style.top = `${y}px`;
    };
    place(this.#leftZoneRef.value, this.#leftBaseRef.value, false);
    if (this.#isTwinStick) {
      place(this.#rightZoneRef.value, this.#rightBaseRef.value, true);
    }
  };

  #updateStick(
    stick: StickInternal,
    clientX: number,
    clientY: number,
    knob: HTMLDivElement | undefined,
    emit: Emitter<StickVector>,
  ) {
    const dx = clientX - stick.originX;
    const dy = clientY - stick.originY;
    const dist = Math.hypot(dx, dy);
    const clamped = Math.min(dist, MAX_RADIUS);
    const rawMag = clamped / MAX_RADIUS;

    if (knob) {
      const kx = dist > 0.001 ? (dx / dist) * clamped : 0;
      const ky = dist > 0.001 ? (dy / dist) * clamped : 0;
      knob.style.transform = `translate3d(${kx}px, ${ky}px, 0)`;
    }

    if (rawMag < DEADZONE) {
      stick.vec = { x: 0, y: 0, magnitude: 0, angle: 0, active: true };
    } else {
      const mag = (rawMag - DEADZONE) / (1 - DEADZONE);
      const nx = (dx / dist) * mag;
      const ny = (dy / dist) * mag;
      const snapped = this.#applySnap(nx, ny, mag);
      stick.vec = { x: snapped.x, y: snapped.y, magnitude: mag, angle: snapped.angle, active: true };
    }
    emit(stick.vec);
  }

  #resetStick(
    stick: StickInternal,
    zone: HTMLDivElement | undefined,
    base: HTMLDivElement | undefined,
    knob: HTMLDivElement | undefined,
    isRight: boolean,
    emit: Emitter<StickVector>,
  ) {
    stick.pointerId = null;
    stick.vec = ZERO_STICK();
    base?.classList.remove('active');
    if (knob) knob.style.transform = 'translate3d(0, 0, 0)';
    if (zone && base) {
      const rect = zone.getBoundingClientRect();
      base.style.left = `${isRight ? rect.width - 82 : 82}px`;
      base.style.top = `${rect.height - 82}px`;
    }
    emit(stick.vec);
  }

  #onZoneDown = (isRight: boolean) => (e: PointerEvent) => {
    const stick = isRight ? this.#right : this.#left;
    if (stick.pointerId !== null) return;
    const zone = isRight ? this.#rightZoneRef.value : this.#leftZoneRef.value;
    const base = isRight ? this.#rightBaseRef.value : this.#leftBaseRef.value;
    const knob = isRight ? this.#rightKnobRef.value : this.#leftKnobRef.value;
    if (!zone || !base) return;

    e.preventDefault();
    zone.setPointerCapture(e.pointerId);
    stick.pointerId = e.pointerId;

    const rect = zone.getBoundingClientRect();
    if (this.#isFixed) {
      const cx = isRight ? rect.width - 82 : 82;
      const cy = rect.height - 82;
      stick.originX = rect.left + cx;
      stick.originY = rect.top + cy;
    } else {
      const lx = Math.max(58, Math.min(rect.width - 58, e.clientX - rect.left));
      const ly = Math.max(58, Math.min(rect.height - 58, e.clientY - rect.top));
      base.style.left = `${lx}px`;
      base.style.top = `${ly}px`;
      stick.originX = rect.left + lx;
      stick.originY = rect.top + ly;
    }

    base.classList.add('active');
    this.#haptic();
    this.#updateStick(stick, e.clientX, e.clientY, knob, isRight ? this.aim : this.move);
  };

  #onZoneMove = (isRight: boolean) => (e: PointerEvent) => {
    const stick = isRight ? this.#right : this.#left;
    if (stick.pointerId !== e.pointerId) return;
    e.preventDefault();
    const knob = isRight ? this.#rightKnobRef.value : this.#leftKnobRef.value;
    this.#updateStick(stick, e.clientX, e.clientY, knob, isRight ? this.aim : this.move);
  };

  #onZoneUp = (isRight: boolean) => (e: PointerEvent) => {
    const stick = isRight ? this.#right : this.#left;
    if (stick.pointerId !== e.pointerId) return;
    const zone = isRight ? this.#rightZoneRef.value : this.#leftZoneRef.value;
    const base = isRight ? this.#rightBaseRef.value : this.#leftBaseRef.value;
    const knob = isRight ? this.#rightKnobRef.value : this.#leftKnobRef.value;
    this.#resetStick(stick, zone, base, knob, isRight, isRight ? this.aim : this.move);
  };

  #onActionDown = (id: string) => (e: PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget as HTMLButtonElement;
    target.setPointerCapture(e.pointerId);
    target.classList.add('pressed');
    this.#btnPointers.set(e.pointerId, id);
    if (!this.#pressed.has(id)) {
      this.#pressed.add(id);
      this.#haptic();
      this.actiondown(id);
    }
  };

  #onActionUp = (e: PointerEvent) => {
    const id = this.#btnPointers.get(e.pointerId);
    if (!id) return;
    this.#btnPointers.delete(e.pointerId);
    const target = e.currentTarget as HTMLButtonElement;
    target.classList.remove('pressed');
    if (this.#pressed.has(id)) {
      this.#pressed.delete(id);
      this.actionup(id);
    }
  };

  #resetAll = () => {
    this.#resetStick(
      this.#left,
      this.#leftZoneRef.value,
      this.#leftBaseRef.value,
      this.#leftKnobRef.value,
      false,
      this.move,
    );
    if (this.#isTwinStick) {
      this.#resetStick(
        this.#right,
        this.#rightZoneRef.value,
        this.#rightBaseRef.value,
        this.#rightKnobRef.value,
        true,
        this.aim,
      );
    }
    for (const id of [...this.#pressed]) {
      this.#pressed.delete(id);
      this.actionup(id);
    }
    this.#btnPointers.clear();
  };

  @mounted()
  #init = () => {
    this.#placeDefaultSticks();
    const ro = new ResizeObserver(this.#placeDefaultSticks);
    if (this.#leftZoneRef.value) ro.observe(this.#leftZoneRef.value);
    if (this.#rightZoneRef.value) ro.observe(this.#rightZoneRef.value);
    window.addEventListener('resize', this.#placeDefaultSticks);
    window.addEventListener('blur', this.#resetAll);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', this.#placeDefaultSticks);
      window.removeEventListener('blur', this.#resetAll);
    };
  };

  @unmounted()
  #cleanup = () => {
    this.#resetAll();
  };

  @template()
  #render = () => {
    const actions = this.actions ?? [];
    const twin = this.#isTwinStick;
    return html`
      <div
        ${this.#leftZoneRef}
        class="zone zone-left"
        @pointerdown=${this.#onZoneDown(false)}
        @pointermove=${this.#onZoneMove(false)}
        @pointerup=${this.#onZoneUp(false)}
        @pointercancel=${this.#onZoneUp(false)}
      >
        <div ${this.#leftBaseRef} class="stick-base">
          <span class="stick-hint">MOVE</span>
          <div ${this.#leftKnobRef} class="stick-knob"></div>
        </div>
      </div>

      <div
        v-if=${twin}
        ${this.#rightZoneRef}
        class="zone zone-right"
        @pointerdown=${this.#onZoneDown(true)}
        @pointermove=${this.#onZoneMove(true)}
        @pointerup=${this.#onZoneUp(true)}
        @pointercancel=${this.#onZoneUp(true)}
      >
        <div ${this.#rightBaseRef} class="stick-base aim">
          <span class="stick-hint">AIM</span>
          <div ${this.#rightKnobRef} class="stick-knob"></div>
        </div>
      </div>

      <div v-if=${actions.length > 0} class=${classMap({ 'actions-cluster': true, 'above-aim': twin })}>
        ${actions.map((act) => {
          const ready = act.ready ?? 1;
          const pct = Math.max(0, Math.min(100, Math.round(ready * 100)));
          return html`
            <button
              type="button"
              class=${classMap({
                'action-btn': true,
                primary: !!act.primary && !twin,
                compact: twin,
                cooling: ready < 0.99,
              })}
              style=${styleMap(act.color ? { '--btn-accent': act.color } : {})}
              @pointerdown=${this.#onActionDown(act.id)}
              @pointerup=${this.#onActionUp}
              @pointercancel=${this.#onActionUp}
            >
              <span class="action-fill" style=${styleMap({ height: `${pct}%` })}></span>
              <span class="action-label">${act.label}</span>
            </button>
          `;
        })}
      </div>
    `;
  };
}

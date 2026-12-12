import type { RuntimeSnapshot } from './Runtime';

/**
 * Driving with a Bluetooth gamepad such as a PS4 DualShock 4 (ADR-047). Pure: the UI hook feeds it
 * the pad's events and a clock, and it calls the same runtime intents the touch controls call, so
 * every rule of manual driving (frames, caps, assisted driving, autonomy cancel) still applies.
 *
 * Buttons use the PlayStation names for Android's standard gamepad positions:
 * cross = A (bottom), circle = B (right), square = X (left), triangle = Y (top).
 */

/** Stick travel ignored around the center, so a resting stick never drives BB-8. */
export const PAD_DEADZONE = 0.15;
/** How often a held stick is sent again: doc 06 asks for 150–200 ms to feed the 500 ms dead man. */
export const PAD_HEARTBEAT_MS = 175;
/**
 * Android only reports a stick when it moves. A held stick that reports nothing for this long
 * stops BB-8, in case the pad died without Android noticing yet; any stick movement resumes.
 */
export const PAD_STALE_MS = 5000;
/** How fast the left stick turns BB-8 while aiming, at full tilt. */
export const PAD_AIM_DEG_PER_S = 120;

export type PadTarget = {
  getSnapshot(): Pick<RuntimeSnapshot, 'aiming' | 'aimHeadingDeg' | 'mode' | 'maxSpeed'>;
  setJoystick(x: number, y: number): void;
  releaseJoystick(): Promise<void>;
  emergencyStop(): Promise<void>;
  beginAim(): Promise<void>;
  confirmAim(): Promise<void>;
  cancelAim(): Promise<void>;
  setAimHeading(headingDeg: number): void;
  returnHome(): void;
  startPatrol(): void;
  stopPatrol(): Promise<void>;
  setMaxSpeed(speed: number): void;
};

/** Scales a stick so the deadzone edge is 0 and full tilt is 1, keeping its direction. */
export function shapeStick(x: number, y: number, deadzone = PAD_DEADZONE): [number, number] {
  const magnitude = Math.hypot(x, y);
  if (!Number.isFinite(magnitude) || magnitude <= deadzone) return [0, 0];
  const scaled = Math.min(1, (magnitude - deadzone) / (1 - deadzone));
  return [(x / magnitude) * scaled, (y / magnitude) * scaled];
}

export class GamepadDriver {
  private x = 0;
  private y = 0;
  private driving = false;
  /** After STOP or a button that hands BB-8 to Aim or autonomy, the stick drives again only once centered. */
  private needsCenter = false;
  private lastInputAtMs = 0;
  private lastSentAtMs = 0;
  private lastTickAtMs: number | null = null;
  private aimHeading: number | null = null;

  /** `speeds` are the Speed switch's stops, slowest first; the D-pad steps through them. */
  constructor(private readonly target: PadTarget, private readonly speeds: readonly number[]) {}

  /** The left stick, as Android reports it: x right, y down, both −1…1. */
  stick(nowMs: number, rawX: number, rawY: number): void {
    [this.x, this.y] = shapeStick(rawX, -rawY);
    this.lastInputAtMs = nowMs;
    if (this.target.getSnapshot().aiming) {
      this.driving = false; // beginAim already stopped BB-8
      return;
    }
    if (this.x === 0 && this.y === 0) {
      this.needsCenter = false;
      this.release();
      return;
    }
    if (this.needsCenter) return;
    this.driving = true;
    this.lastSentAtMs = nowMs;
    this.target.setJoystick(this.x, this.y);
  }

  button(name: string, pressed: boolean): void {
    if (!pressed) return;
    const { aiming, mode, maxSpeed } = this.target.getSnapshot();
    switch (name) {
      case 'circle': // red, like STOP on screen
        this.holdStick();
        if (aiming) void this.target.cancelAim();
        else void this.target.emergencyStop();
        return;
      case 'cross':
        this.holdStick();
        if (aiming) void this.target.confirmAim();
        else void this.target.emergencyStop().then(() => this.target.beginAim());
        return;
      case 'triangle':
        if (aiming) return;
        this.holdStick();
        this.target.returnHome();
        return;
      case 'square':
        if (aiming) return;
        if (mode === 'patrol') void this.target.stopPatrol();
        else {
          this.holdStick();
          this.target.startPatrol();
        }
        return;
      case 'up':
      case 'down': {
        if (aiming) return;
        const next = name === 'up'
          ? this.speeds.find(speed => speed > maxSpeed)
          : [...this.speeds].reverse().find(speed => speed < maxSpeed);
        if (next !== undefined) this.target.setMaxSpeed(next);
        return;
      }
    }
  }

  /** Call every 100 ms or so while the pad is in use. */
  tick(nowMs: number): void {
    const elapsedMs = this.lastTickAtMs === null ? 0 : Math.max(0, nowMs - this.lastTickAtMs);
    this.lastTickAtMs = nowMs;
    const { aiming, aimHeadingDeg } = this.target.getSnapshot();
    if (aiming) {
      this.aimHeading ??= aimHeadingDeg;
      if (this.x === 0) return;
      this.aimHeading = (this.aimHeading + this.x * PAD_AIM_DEG_PER_S * elapsedMs / 1000 + 360) % 360;
      this.target.setAimHeading(this.aimHeading);
      return;
    }
    this.aimHeading = null;
    if (!this.driving) return;
    if (nowMs - this.lastInputAtMs >= PAD_STALE_MS) {
      this.release();
      return;
    }
    if (nowMs - this.lastSentAtMs >= PAD_HEARTBEAT_MS) {
      this.lastSentAtMs = nowMs;
      this.target.setJoystick(this.x, this.y);
    }
  }

  /** The pad went away, the app left the foreground, or the Drive screen closed. */
  stop(): void {
    this.aimHeading = null;
    this.lastTickAtMs = null;
    this.release();
    this.holdStick();
  }

  /** A pushed, jittering stick must not undo a STOP or take BB-8 back from Aim or autonomy. */
  private holdStick(): void {
    this.driving = false;
    if (this.x !== 0 || this.y !== 0) this.needsCenter = true;
  }

  private release(): void {
    if (!this.driving) return;
    this.driving = false;
    void this.target.releaseJoystick();
  }
}

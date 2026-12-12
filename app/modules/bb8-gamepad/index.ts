import { NativeModule, requireOptionalNativeModule } from 'expo';

/** Left stick as Android reports it: x right, y down, both −1…1. */
export type StickEvent = { x: number; y: number };
/** PlayStation names for Android's standard gamepad buttons, and up/down/left/right for the D-pad. */
export type ButtonEvent = { button: string; pressed: boolean };
export type ControllersEvent = { names: string[] };

type Events = {
  onStick(event: StickEvent): void;
  onButton(event: ButtonEvent): void;
  onControllers(event: ControllersEvent): void;
};

declare class Bb8GamepadModule extends NativeModule<Events> {
  /** Names of the gamepads Android has connected now. */
  controllers(): string[];
}

/**
 * The local Bb8Gamepad module (ADR-048), or null in a build that predates it: an APK built
 * before the gamepad simply has no gamepad, and the touch controls work as always.
 */
export const Gamepad = requireOptionalNativeModule<Bb8GamepadModule>('Bb8Gamepad');

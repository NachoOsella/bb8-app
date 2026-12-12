package app.bb8.gamepad

import android.content.Context
import android.hardware.input.InputManager
import android.os.Handler
import android.os.Looper
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.Window
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlin.math.roundToInt

/**
 * Bluetooth gamepads (a PS4 DualShock 4, or any pad Android maps to its standard layout) for the
 * Drive screen (ADR-047). React Native never sees joystick motion, so this wraps the activity's
 * window callback: while JS listens, gamepad sticks and buttons become events and are consumed
 * (circle no longer acts as Back); everything else passes through untouched.
 *
 * Events: onStick { x, y } for the left stick on each change (Android axes, y grows downward),
 * onButton { button, pressed } with PlayStation names, onControllers { names } when pads come or go.
 */
class Bb8GamepadModule : Module() {
  @Volatile private var observing = false
  private var hatX = 0
  private var hatY = 0
  private var lastX = Float.NaN
  private var lastY = Float.NaN
  private var deviceListener: InputManager.InputDeviceListener? = null
  private val main = Handler(Looper.getMainLooper())

  override fun definition() = ModuleDefinition {
    Name("Bb8Gamepad")

    Events("onStick", "onButton", "onControllers")

    OnStartObserving {
      observing = true
      main.post {
        attach()
        listenForDevices()
        emitControllers()
      }
    }

    OnStopObserving {
      observing = false
      main.post { stopListeningForDevices() }
    }

    // A recreated activity has a new window; wrap it too.
    OnActivityEntersForeground {
      if (observing) main.post { attach() }
    }

    OnDestroy {
      observing = false
      main.post { stopListeningForDevices() }
    }

    Function("controllers") { controllerNames() }
  }

  private fun attach() {
    val window = appContext.currentActivity?.window ?: return
    val current = window.callback ?: return
    if (current is GamepadWindowCallback) {
      current.module = this
      return
    }
    window.callback = GamepadWindowCallback(current, this)
  }

  private fun listenForDevices() {
    if (deviceListener != null) return
    val manager = inputManager() ?: return
    val listener = object : InputManager.InputDeviceListener {
      override fun onInputDeviceAdded(deviceId: Int) = emitControllers()
      override fun onInputDeviceRemoved(deviceId: Int) = emitControllers()
      override fun onInputDeviceChanged(deviceId: Int) = emitControllers()
    }
    manager.registerInputDeviceListener(listener, main)
    deviceListener = listener
  }

  private fun stopListeningForDevices() {
    val listener = deviceListener ?: return
    inputManager()?.unregisterInputDeviceListener(listener)
    deviceListener = null
  }

  private fun inputManager(): InputManager? =
    appContext.reactContext?.getSystemService(Context.INPUT_SERVICE) as? InputManager

  private fun emitControllers() {
    if (!observing) return
    val names = controllerNames()
    if (names.isEmpty()) {
      // The next pad starts from rest.
      hatX = 0
      hatY = 0
      lastX = Float.NaN
      lastY = Float.NaN
    }
    sendEvent("onControllers", mapOf("names" to names))
  }

  private fun controllerNames(): List<String> =
    InputDevice.getDeviceIds().toList().mapNotNull { id ->
      val device = InputDevice.getDevice(id) ?: return@mapNotNull null
      if (!device.isVirtual && isPad(device.sources)) device.name else null
    }

  /** True when the event was a gamepad's and was turned into a JS event. */
  internal fun handleMotion(event: MotionEvent): Boolean {
    if (!observing || !event.isFromSource(InputDevice.SOURCE_JOYSTICK)) return false
    if (event.actionMasked != MotionEvent.ACTION_MOVE) return false

    val x = quantize(event.getAxisValue(MotionEvent.AXIS_X))
    val y = quantize(event.getAxisValue(MotionEvent.AXIS_Y))
    if (x != lastX || y != lastY) {
      lastX = x
      lastY = y
      sendEvent("onStick", mapOf("x" to x, "y" to y))
    }

    // Most pads, the DualShock 4 included, report the D-pad as a hat axis rather than keys.
    val newHatX = event.getAxisValue(MotionEvent.AXIS_HAT_X).roundToInt()
    val newHatY = event.getAxisValue(MotionEvent.AXIS_HAT_Y).roundToInt()
    if (newHatX != hatX) {
      if (hatX != 0) sendButton(if (hatX < 0) "left" else "right", false)
      if (newHatX != 0) sendButton(if (newHatX < 0) "left" else "right", true)
      hatX = newHatX
    }
    if (newHatY != hatY) {
      if (hatY != 0) sendButton(if (hatY < 0) "up" else "down", false)
      if (newHatY != 0) sendButton(if (newHatY < 0) "up" else "down", true)
      hatY = newHatY
    }
    return true
  }

  /** True when the key was a gamepad button and was turned into a JS event. */
  internal fun handleKey(event: KeyEvent): Boolean {
    if (!observing || !isPad(event.source)) return false
    val name = buttonName(event.keyCode) ?: return false
    when (event.action) {
      KeyEvent.ACTION_DOWN -> if (event.repeatCount == 0) sendButton(name, true)
      KeyEvent.ACTION_UP -> sendButton(name, false)
    }
    return true
  }

  private fun sendButton(name: String, pressed: Boolean) {
    sendEvent("onButton", mapOf("button" to name, "pressed" to pressed))
  }

  private companion object {
    fun isPad(sources: Int): Boolean =
      (sources and InputDevice.SOURCE_GAMEPAD) == InputDevice.SOURCE_GAMEPAD ||
        (sources and InputDevice.SOURCE_JOYSTICK) == InputDevice.SOURCE_JOYSTICK

    /** Two decimals are plenty and keep a jittery stick from flooding the bridge. */
    fun quantize(value: Float): Float = (value * 100f).roundToInt() / 100f

    /** Android's standard gamepad positions, by PlayStation name (DualShock 4 on Android 10+). */
    fun buttonName(keyCode: Int): String? = when (keyCode) {
      KeyEvent.KEYCODE_BUTTON_A -> "cross"
      KeyEvent.KEYCODE_BUTTON_B -> "circle"
      KeyEvent.KEYCODE_BUTTON_X -> "square"
      KeyEvent.KEYCODE_BUTTON_Y -> "triangle"
      KeyEvent.KEYCODE_BUTTON_L1 -> "l1"
      KeyEvent.KEYCODE_BUTTON_R1 -> "r1"
      KeyEvent.KEYCODE_BUTTON_L2 -> "l2"
      KeyEvent.KEYCODE_BUTTON_R2 -> "r2"
      KeyEvent.KEYCODE_BUTTON_THUMBL -> "l3"
      KeyEvent.KEYCODE_BUTTON_THUMBR -> "r3"
      KeyEvent.KEYCODE_BUTTON_SELECT -> "share"
      KeyEvent.KEYCODE_BUTTON_START -> "options"
      KeyEvent.KEYCODE_DPAD_UP -> "up"
      KeyEvent.KEYCODE_DPAD_DOWN -> "down"
      KeyEvent.KEYCODE_DPAD_LEFT -> "left"
      KeyEvent.KEYCODE_DPAD_RIGHT -> "right"
      else -> null
    }
  }
}

/** Sees gamepad input before the activity does; delegates everything else unchanged. */
internal class GamepadWindowCallback(
  private val wrapped: Window.Callback,
  var module: Bb8GamepadModule,
) : Window.Callback by wrapped {
  override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean =
    module.handleMotion(event) || wrapped.dispatchGenericMotionEvent(event)

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    module.handleKey(event) || wrapped.dispatchKeyEvent(event)
}

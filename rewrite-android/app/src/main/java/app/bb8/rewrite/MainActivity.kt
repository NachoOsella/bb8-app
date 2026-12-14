package app.bb8.rewrite

import android.Manifest
import android.content.pm.PackageManager
import android.hardware.input.InputManager
import android.os.Build
import android.os.Bundle
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.enableEdgeToEdge
import app.bb8.rewrite.ui.DroidApp

class MainActivity : ComponentActivity() {
    private lateinit var session: SurveySession
    private val pads = object : InputManager.InputDeviceListener {
        override fun onInputDeviceAdded(deviceId: Int) = Unit
        override fun onInputDeviceChanged(deviceId: Int) = session.onGamepadLost(deviceId)
        override fun onInputDeviceRemoved(deviceId: Int) = session.onGamepadLost(deviceId)
    }
    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { _ ->
        if (!::session.isInitialized) return@registerForActivityResult
        if (requiredPermissions().all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }) {
            session.doScan()
        } else {
            session.notice("Falta permiso de Bluetooth. Podés habilitarlo en Ajustes o abrir la demo.")
        }
    }

    private fun requiredPermissions(): Array<String> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) arrayOf(
            Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT,
        ) else arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        session = SurveySession(applicationContext) {
            val missing = requiredPermissions().filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
            if (missing.isEmpty()) session.doScan() else permissions.launch(missing.toTypedArray())
        }
        setContent { DroidApp(session.state, session) }
    }

    override fun onResume() {
        super.onResume()
        if (::session.isInitialized) {
            getSystemService(InputManager::class.java)?.registerInputDeviceListener(pads, null)
            session.resume()
        }
    }

    override fun onPause() {
        if (::session.isInitialized) {
            session.suspendMotion()
            getSystemService(InputManager::class.java)?.unregisterInputDeviceListener(pads)
        }
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        if (!hasFocus && ::session.isInitialized) session.controlLost()
        super.onWindowFocusChanged(hasFocus)
    }

    override fun onStop() {
        if (::session.isInitialized) session.closePhysicalLinkInBackground()
        super.onStop()
    }

    override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean {
        if (::session.isInitialized && event.isFromSource(InputDevice.SOURCE_JOYSTICK)) {
            if (event.action == MotionEvent.ACTION_CANCEL) {
                session.onGamepadLost(event.deviceId)
                return true
            }
            if (event.action != MotionEvent.ACTION_MOVE || !hasWindowFocus()) return super.dispatchGenericMotionEvent(event)
            val x = event.getAxisValue(MotionEvent.AXIS_X)
            val y = -event.getAxisValue(MotionEvent.AXIS_Y)
            val flatX = event.device?.getMotionRange(MotionEvent.AXIS_X, event.source)?.flat ?: 0.12f
            val flatY = event.device?.getMotionRange(MotionEvent.AXIS_Y, event.source)?.flat ?: 0.12f
            session.gamepad(
                if (kotlin.math.abs(x) <= flatX) 0f else x,
                if (kotlin.math.abs(y) <= flatY) 0f else y,
                event.deviceId, event.eventTime,
            )
            return true
        }
        return super.dispatchGenericMotionEvent(event)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (::session.isInitialized && event.isFromSource(InputDevice.SOURCE_GAMEPAD) &&
            event.keyCode == KeyEvent.KEYCODE_BUTTON_B) {
            if (event.action == KeyEvent.ACTION_DOWN || event.action == KeyEvent.ACTION_UP) {
                session.stopKey(event.deviceId, event.action == KeyEvent.ACTION_DOWN)
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onDestroy() {
        if (::session.isInitialized) session.close()
        super.onDestroy()
    }
}

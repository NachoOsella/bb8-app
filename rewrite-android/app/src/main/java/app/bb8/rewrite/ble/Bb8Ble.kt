package app.bb8.rewrite.ble

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import app.bb8.rewrite.core.Motion
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One foreground controller per app session. Never reconnects or starts driving by itself.
 * All Bluetooth work is serialized off the main thread, including the motion watchdog.
 * A callback from an old GATT cannot complete an operation on a replacement link.
 */
@SuppressLint("MissingPermission") // Runtime checks below, with revocation handled on every event.
@Suppress("DEPRECATION") // Android 8–12L requires the old characteristic/descriptor API.
class Bb8Ble(context: Context, private val listener: BleListener) : AutoCloseable {
    private val app = context.applicationContext
    private val thread = HandlerThread("BB8-Bluetooth").apply { start() }
    private val worker = Handler(thread.looper)
    private val disposed = AtomicBoolean(false)
    private val inbox = MotionInbox()
    private var activeControl = -1L
    private val devices = mutableMapOf<String, BluetoothDevice>()
    private var scanCallback: ScanCallback? = null
    private var scanner: BluetoothLeScanner? = null
    private var link: BluetoothGatt? = null
    private var command: BluetoothGattCharacteristic? = null
    private var stage = Stage.IDLE
    private var deadline = 0L
    private var session: RobotSession? = null
    private var disconnecting = false

    private enum class Stage(val label: String) {
        IDLE("inactivo"), CONNECT("conexión"), SERVICES("servicios"),
        UNLOCK("activación"), POWER("potencia"), NOTIFY("notificaciones"), WAKE("despertar"),
        PROTOCOL("protocolo"),
    }

    private fun now() = SystemClock.elapsedRealtime()

    private fun post(action: () -> Unit) {
        if (!disposed.get()) worker.post { if (!disposed.get()) guard(action) }
    }

    private fun guard(action: () -> Unit) {
        try {
            action()
        } catch (_: SecurityException) {
            release("Falta permiso de Bluetooth. Revisá Ajustes.")
        } catch (e: RuntimeException) {
            release("Error Bluetooth en ${stage.label} · ${e.javaClass.simpleName}")
        }
    }

    private fun adapter(): BluetoothAdapter? {
        val required = if (Build.VERSION.SDK_INT >= 31)
            listOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
        else listOf(Manifest.permission.ACCESS_FINE_LOCATION)
        if (required.any { app.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }) {
            listener.onState(false, "Falta permiso para buscar y conectar por Bluetooth")
            return null
        }
        val adapter = app.getSystemService(BluetoothManager::class.java)?.adapter
        if (adapter == null || !adapter.isEnabled) {
            listener.onState(false, "Activá Bluetooth para buscar tu BB-8")
            return null
        }
        return adapter
    }

    fun scan() = post {
        if (link != null) {
            listener.onDiagnostic("Desconectá el robot actual antes de buscar otro.")
            return@post
        }
        stopScan()
        devices.clear()
        val adapter = adapter() ?: return@post
        val radio = adapter.bluetoothLeScanner
        if (radio == null) {
            listener.onState(false, "Escaneo BLE no disponible")
            return@post
        }
        val callback = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, result: ScanResult) = found(result)

            override fun onBatchScanResults(results: MutableList<ScanResult>) {
                results.forEach { found(it) }
            }

            private fun found(result: ScanResult) = post {
                if (scanCallback !== this || devices.size >= 32) return@post
                val device = result.device
                val name = result.scanRecord?.deviceName ?: device.name ?: return@post
                val id = device.address
                if (!name.startsWith("BB-") || id in devices) return@post
                devices[id] = device
                listener.onDevice(id, name.take(32).filterNot { it.isISOControl() })
            }

            override fun onScanFailed(errorCode: Int) = post {
                if (scanCallback !== this) return@post
                stopScan()
                listener.onState(false, "Error de escaneo $errorCode · esperá unos segundos y reintentá")
            }
        }
        scanner = radio
        scanCallback = callback
        val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
        radio.startScan(null, settings, callback)
        listener.onState(false, "Buscando BB-8 por Bluetooth…")
        worker.postDelayed(scanTimeout, 10_000)
    }

    private val scanTimeout = Runnable {
        stopScan()
        listener.onState(false, if (devices.isEmpty()) "No encontré BB-8. Acercalo y volvé a buscar."
            else "Elegí tu BB-8")
    }

    private fun stopScan() {
        worker.removeCallbacks(scanTimeout)
        val radio = scanner
        val callback = scanCallback
        scanner = null
        scanCallback = null
        if (radio != null && callback != null) runCatching { radio.stopScan(callback) }
    }

    fun connect(id: String) = post {
        if (link != null) {
            listener.onState(session?.ready == true, "Ya hay una conexión en curso.")
            return@post
        }
        stopScan()
        val device = devices[id]
        if (device == null) {
            listener.onState(false, "Volvé a buscar tu BB-8 antes de conectar")
            return@post
        }
        adapter() ?: return@post
        inbox.cancel()
        moveTo(Stage.CONNECT, 12_000)
        listener.onState(false, "Conectando con BB-8…")
        link = device.connectGatt(app, false, callbacks, BluetoothDevice.TRANSPORT_LE)
        if (link == null) release("Android no pudo iniciar la conexión BLE")
        else worker.post(ticker)
    }

    fun roll(motion: Motion, manualUntil: Long? = null, beatUntil: Long? = null) {
        if (motion.speed <= 0.0 || !motion.speed.isFinite() || !motion.headingRad.isFinite()) {
            stop()
            return
        }
        if (disposed.get()) return
        val token = inbox.offer(motion, now(), manualUntil, beatUntil) ?: return
        post {
            val latest = inbox.take(token) ?: return@post
            activeControl = token
            if (!disconnecting) session?.roll(latest.motion, latest.issued, now(), latest.manualUntil, latest.beatUntil)
        }
    }

    fun stop() {
        inbox.cancel()
        post { session?.stop(now()) }
    }

    fun aim() {
        inbox.cancel()
        post { if (!disconnecting) session?.aim(now()) }
    }

    fun disconnect() {
        inbox.cancel()
        post { beginClose() }
    }

    override fun close() {
        if (!disposed.compareAndSet(false, true)) return
        inbox.cancel()
        // Leave callbacks and ticker running until STOP completes or the deadline expires.
        worker.post { guard { beginClose() } }
    }

    private fun beginClose() {
        if (disconnecting) return
        disconnecting = true
        val current = session
        if (current != null) current.shutdown(now(), "Desconectado")
        else release("Desconectado")
    }

    private fun release(reason: String) {
        worker.removeCallbacks(ticker)
        stopScan()
        inbox.cancel()
        session = null
        val previous = link
        link = null
        command = null
        stage = Stage.IDLE
        disconnecting = false
        if (previous != null) {
            runCatching { previous.disconnect() }
            runCatching { previous.close() }
        }
        if (disposed.get()) thread.quitSafely()
        else listener.onState(false, reason)
    }

    private val ticker = object : Runnable {
        override fun run() = guard {
            val time = now()
            if (stage == Stage.PROTOCOL) session?.tick(time)
            else if (time >= deadline) release("Tiempo agotado: ${stage.label}")
            if (link != null) worker.postDelayed(this, 20)
        }
    }

    private fun moveTo(next: Stage, timeout: Long = 1_500L) {
        stage = next
        deadline = now() + timeout
        listener.onDiagnostic("BLE · ${next.label}")
    }

    private fun event(gatt: BluetoothGatt, operation: String, status: Int, action: () -> Unit) {
        worker.post {
            if (link === gatt) guard {
                if (status == BluetoothGatt.GATT_SUCCESS) action()
                else release("Error GATT $status · $operation")
            }
        }
    }

    private val callbacks = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) =
            event(gatt, "conexión", status) {
                when (newState) {
                    BluetoothProfile.STATE_CONNECTED -> if (stage == Stage.CONNECT) {
                        moveTo(Stage.SERVICES, 8_000)
                        if (!gatt.discoverServices()) release("No se pudo leer los servicios de BB-8")
                    }
                    BluetoothProfile.STATE_DISCONNECTED -> release("Se desconectó BB-8")
                }
            }

        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) =
            event(gatt, "servicios", status) {
                if (stage != Stage.SERVICES) return@event
                val tx = gatt.getService(ROBOT)?.getCharacteristic(COMMAND)
                val rx = gatt.getService(ROBOT)?.getCharacteristic(RESPONSE)
                if (tx == null || rx == null || tx.properties and WRITE == 0 ||
                    rx.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY == 0
                ) {
                    release("El dispositivo no ofrece los servicios de BB-8")
                    return@event
                }
                command = tx
                radioWrite(gatt, Stage.UNLOCK, UNLOCK, "011i3".toByteArray(Charsets.US_ASCII))
            }

        override fun onCharacteristicWrite(
            gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int,
        ) = event(gatt, "escritura", status) {
            val id = characteristic.uuid
            when {
                stage == Stage.UNLOCK && id == UNLOCK -> radioWrite(gatt, Stage.POWER, TX_POWER, byteArrayOf(7))
                stage == Stage.POWER && id == TX_POWER -> subscribe(gatt)
                stage == Stage.WAKE && id == WAKE -> {
                    moveTo(Stage.PROTOCOL)
                    val tx = checkNotNull(command)
                    session = RobotSession(
                        listener,
                        write = { bytes -> write(gatt, tx, bytes) },
                        invalidateMotion = inbox::cancel,
                        end = ::release,
                        controlCurrent = { inbox.isCurrent(activeControl) },
                    ).also { it.wakeCompleted(now()) }
                }
                stage == Stage.PROTOCOL && id == COMMAND -> session?.written(now())
                else -> release("Confirmación BLE inesperada · ${stage.label}")
            }
        }

        override fun onDescriptorWrite(gatt: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) =
            event(gatt, "notificaciones", status) {
                if (stage == Stage.NOTIFY && descriptor.uuid == CCCD && descriptor.characteristic.uuid == RESPONSE)
                    radioWrite(gatt, Stage.WAKE, WAKE, byteArrayOf(1))
                else release("No se confirmaron las notificaciones de BB-8")
            }

        @Deprecated("Used by Android through API 32")
        override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
            if (Build.VERSION.SDK_INT < 33) characteristic.value?.let { notify(gatt, characteristic, it) }
        }

        override fun onCharacteristicChanged(
            gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, value: ByteArray,
        ) = notify(gatt, characteristic, value)

        private fun notify(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, bytes: ByteArray) {
            if (characteristic.uuid != RESPONSE) return
            val received = now()
            val copy = bytes.clone()
            event(gatt, "notificación", BluetoothGatt.GATT_SUCCESS) {
                session?.receive(copy, received, now())
            }
        }

        override fun onServiceChanged(gatt: BluetoothGatt) =
            event(gatt, "servicios modificados", BluetoothGatt.GATT_SUCCESS) {
                release("Cambiaron los servicios de BB-8. Reconectá.")
            }
    }

    private fun radioWrite(gatt: BluetoothGatt, next: Stage, id: UUID, bytes: ByteArray) {
        moveTo(next)
        val destination = gatt.getService(RADIO)?.getCharacteristic(id)
        if (destination == null || destination.properties and WRITE == 0 || !write(gatt, destination, bytes)) {
            release("No se pudo completar: ${next.label}")
        }
    }

    private fun subscribe(gatt: BluetoothGatt) {
        moveTo(Stage.NOTIFY)
        val response = gatt.getService(ROBOT)?.getCharacteristic(RESPONSE)
        val cccd = response?.getDescriptor(CCCD)
        if (response == null || cccd == null || !gatt.setCharacteristicNotification(response, true)) {
            release("BB-8 no acepta notificaciones BLE")
            return
        }
        val bytes = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
        val accepted = if (Build.VERSION.SDK_INT >= 33) {
            gatt.writeDescriptor(cccd, bytes) == BluetoothStatusCodes.SUCCESS
        } else {
            cccd.value = bytes
            gatt.writeDescriptor(cccd)
        }
        if (!accepted) release("No se pudo activar la telemetría BLE")
    }

    private fun write(gatt: BluetoothGatt, to: BluetoothGattCharacteristic, bytes: ByteArray): Boolean {
        val kind = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        return if (Build.VERSION.SDK_INT >= 33) {
            gatt.writeCharacteristic(to, bytes, kind) == BluetoothStatusCodes.SUCCESS
        } else {
            to.writeType = kind
            to.value = bytes
            gatt.writeCharacteristic(to)
        }
    }

    private companion object {
        const val WRITE = BluetoothGattCharacteristic.PROPERTY_WRITE
        fun uuid(part: String): UUID = UUID.fromString("22bb746f-$part-7554-2d6f-726568705327")
        val RADIO = uuid("2bb0")
        val UNLOCK = uuid("2bbd")
        val TX_POWER = uuid("2bb2")
        val WAKE = uuid("2bbf")
        val ROBOT = uuid("2ba0")
        val COMMAND = uuid("2ba1")
        val RESPONSE = uuid("2ba6")
        val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
    }
}

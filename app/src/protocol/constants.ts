export const NAME_PREFIX = 'BB-'; // doc 04 §2.1 [S1]
export const BLE_SERVICE = '22bb746f-2bb0-7554-2d6f-726568705327'; // doc 04 §2.2
export const ANTI_DOS_CHARACTERISTIC = '22bb746f-2bbd-7554-2d6f-726568705327'; // doc 04 §2.2
export const TX_POWER_CHARACTERISTIC = '22bb746f-2bb2-7554-2d6f-726568705327'; // doc 04 §2.2
export const WAKE_CHARACTERISTIC = '22bb746f-2bbf-7554-2d6f-726568705327'; // doc 04 §2.2
export const ROBOT_SERVICE = '22bb746f-2ba0-7554-2d6f-726568705327'; // doc 04 §2.2
export const COMMAND_CHARACTERISTIC = '22bb746f-2ba1-7554-2d6f-726568705327'; // doc 04 §2.2
export const RESPONSE_CHARACTERISTIC = '22bb746f-2ba6-7554-2d6f-726568705327'; // doc 04 §2.2

export const ANTI_DOS_BYTES = [0x30, 0x31, 0x31, 0x69, 0x33] as const; // doc 04 §2.3: "011i3"
export const TX_POWER = 0x07; // doc 04 §2.3
export const WAKE = 0x01; // doc 04 §2.3
export const WAKE_DELAY_MS = 350; // doc 04 §2.3 (BB-533B)
export const CMD_SAFE_INTERVAL_MS = 60; // doc 04 §2.4 [S1]
export const DEFAULT_MTU_PAYLOAD = 20; // doc 04 §2.4 [S1]

export const SOP1 = 0xff; // doc 04 §3.1 [S1]
export const SOP2_RESPONSE = 0xff; // doc 04 §3.1 [S1]
export const SOP2_NO_RESPONSE = 0xfe; // doc 04 §3.1 [S1], ADR-016
export const SOP2_ASYNC = 0xfe; // doc 04 §3.3 [S1]
export const BYTE_MASK = 0xff; // doc 04 §3.1 [S1]
export const COMMAND_HEADER_SIZE = 6; // doc 04 §3.1 [S1]
export const INCOMING_HEADER_SIZE = 5; // doc 04 §3.2–3.3 [S1]
export const MAX_DLEN = 256; // doc 04 §5 (async DLEN)
export const MAX_COLLECTOR_BUFFER = 1024; // doc 04 §5

export const DID_CORE = 0x00; // doc 04 §4.1 [S1]
export const DID_SPHERO = 0x02; // doc 04 §4.2 [S1]
export const CID_PING = 0x01; // doc 04 §4.1 [S1]
export const CID_GET_VERSIONS = 0x02; // doc 04 §4.1 [S1]
export const CID_GET_POWER_STATE = 0x20; // doc 04 §4.1 [S1]
export const CID_ENABLE_POWER_NOTIFICATIONS = 0x21; // doc 04 §4.1 [S1]
export const CID_SET_DATA_STREAMING = 0x11; // doc 04 §6.1 [S1]
export const CID_CONFIGURE_COLLISION = 0x12; // doc 04 §8.2 [S3]
export const CID_CONFIGURE_LOCATOR = 0x13; // doc 04 §7.1 [S1, S2]
export const CID_SET_INACTIVITY_TIMEOUT = 0x25; // doc 04 §4.1 [S1]
export const CID_SET_HEADING = 0x01; // doc 04 §4.2 [S1]
export const CID_SET_ROTATION_RATE = 0x03; // doc 04 §4.2 [S1][S8]: u8, units of 0.784°/s
export const CID_SET_MAIN_LED = 0x20; // doc 04 §4.2 [S1], D5
export const CID_SET_BACK_LED = 0x21; // doc 04 §4.2 [S1]
export const CID_ROLL = 0x30; // doc 04 §4.2 [S1], D2
export const CID_SET_MOTION_TIMEOUT = 0x34; // doc 04 §4.2 [S8], D6
export const CID_SET_PERSISTENT_OPTIONS = 0x35; // doc 04 §4.2 [S8]: writes the config block
export const CID_GET_PERSISTENT_OPTIONS = 0x36; // doc 04 §4.2 [S8]
export const CID_SET_TEMPORARY_OPTIONS = 0x37; // doc 04 §4.2 [S8]: not kept across power cycles
export const PERSISTENT_OPTION_MOTION_TIMEOUT = 0x10; // doc 04 §4.2 [S8]: bit 4 enables CID 34, UNVERIFIED on BB-8
export const TEMPORARY_OPTION_STOP_ON_DISCONNECT = 0x01; // doc 04 §4.2 [S8]: bit 0, UNVERIFIED on BB-8
export const MOTION_TIMEOUT_MS = 1500; // doc 04 §4.2 "Keep movement alive", 3× the roll keepalive
export const OPTION_FLAGS_DATA_LENGTH = 4; // doc 04 §4.2 [S8]: u32 big-endian
export const ROLL_MODE_STOP = 0x00; // doc 04 §4.2 [S1]
export const ROLL_MODE_GO = 0x01; // doc 04 §4.2 [S1]
export const ROLL_MODE_CALIBRATE = 0x02; // doc 04 §4.2 [S1]
export const ROLL_FORWARD = 0x00; // doc 04 §4.2 [S1]
export const ROLL_REVERSE = 0x01; // doc 04 §4.2 [S1]
export const ASYNC_POWER = 0x01; // doc 04 §9 [S1]
export const ASYNC_STREAMING = 0x03; // doc 04 §6.4 [S1]
export const ASYNC_COLLISION = 0x07; // doc 04 §8.3 [S1, S3]
export const ASYNC_WILL_SLEEP = 0x05; // doc 04 §9 [S1]
export const ASYNC_DID_SLEEP = 0x14; // doc 04 §9 [S1]
export const INACTIVITY_TIMEOUT_SECONDS = 60; // doc 04 §4.1 [S8], ADR-016
export const MAX_UINT16 = 0xffff; // doc 04 §4.1: u16 big-endian parameter limit
export const MAX_HEADING_DEG = 359; // doc 04 §4.2 [S2]: heading 0–359°
export const VERSIONS_DATA_LENGTH = 8; // doc 04 §4.1 [S1]: 8 version bytes
export const POWER_STATE_DATA_LENGTH = 8; // doc 04 §4.1 [S1]: >2B3H
export const VOLTAGE_SCALE = 100; // doc 04 §4.1 [S1]: hundredths of a volt (BB-533B)

// doc 04 §3.4 [S1]
export const MRSP = {
  OK: 0x00,
  UNSPECIFIED_ERROR: 0x01,
  INVALID_CHECKSUM: 0x02,
  COMMAND_FRAGMENT: 0x03,
  UNKNOWN_CID: 0x04,
  COMMAND_NOT_SUPPORTED: 0x05,
  INCORRECT_FORMAT: 0x06,
  INVALID_PARAMETER: 0x07,
  EXECUTION_FAILURE: 0x08,
  UNKNOWN_DID: 0x09,
  VOLTAGE_TOO_LOW: 0x31,
  ILLEGAL_PAGE_NUMBER: 0x32,
  FLASH_FAILURE: 0x33,
  MAIN_APPLICATION_CORRUPTED: 0x34,
  MESSAGE_TIMEOUT: 0x35,
} as const;

// doc 04 §6.2 [S1], descending bit order
export const STREAM_MASK = {
  pitch: 0x00040000, roll: 0x00020000, yaw: 0x00010000,
  ax: 0x00008000, ay: 0x00004000, az: 0x00002000,
  gx: 0x00001000, gy: 0x00000800, gz: 0x00000400,
  backEmfLeft: 0x00000040, backEmfRight: 0x00000020,
} as const;

// doc 04 §6.3 [S1, S2], descending bit order
export const STREAM_MASK2 = {
  qx: 0x80000000, qy: 0x40000000, qz: 0x20000000, qw: 0x10000000,
  locatorX: 0x08000000, locatorY: 0x04000000, accelOne: 0x02000000,
  vx: 0x01000000, vy: 0x00800000, speed: 0x00400000,
} as const;

export const DEFAULT_STREAM_MASK = STREAM_MASK.yaw | STREAM_MASK.ax | STREAM_MASK.ay | STREAM_MASK.az; // doc 04 §6.5
export const DEFAULT_STREAM_MASK2 = STREAM_MASK2.locatorX | STREAM_MASK2.locatorY | STREAM_MASK2.vx | STREAM_MASK2.vy; // doc 04 §6.5
export const DEFAULT_STREAMING = { n: 40, m: 1, mask: DEFAULT_STREAM_MASK, pcnt: 0, mask2: DEFAULT_STREAM_MASK2 } as const; // doc 04 §6.5
export const DEFAULT_COLLISION = { meth: 1, xt: 50, xspd: 70, yt: 50, yspd: 70, dead: 30 } as const; // doc 04 §8.2 [S3], provisional, untested on hardware
export const DEFAULT_LOCATOR = { flags: 0, x: 0, y: 0, yawTare: 0 } as const; // doc 04 §7.2
export const POWER_CRITICAL = 0x04; // doc 04 §4.1, §9
export const ACCEL_SCALE = 4096; // doc 04 §6.2, §8.3
export const GYRO_SCALE = 0.1; // doc 04 §6.2
export const QUATERNION_SCALE = 10000; // doc 04 §6.3
export const COLLISION_DATA_LENGTH = 16; // doc 04 §8.3
export const STREAM_CONFIG_DATA_LENGTH = 13; // doc 04 §6.1
export const LOCATOR_CONFIG_DATA_LENGTH = 7; // doc 04 §7.1
export const MIN_INT16 = -0x8000; // doc 04 §7.1, signed i16 field bounds
export const MAX_INT16 = 0x7fff; // doc 04 §7.1, signed i16 field bounds
export const MAX_UINT32 = 0xffffffff; // doc 04 §6.1, unsigned u32 field bounds

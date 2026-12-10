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
export const CID_SET_INACTIVITY_TIMEOUT = 0x25; // doc 04 §4.1 [S1]
export const CID_SET_HEADING = 0x01; // doc 04 §4.2 [S1]
export const CID_SET_MAIN_LED = 0x20; // doc 04 §4.2 [S1], D5
export const CID_SET_BACK_LED = 0x21; // doc 04 §4.2 [S1]
export const CID_ROLL = 0x30; // doc 04 §4.2 [S1], D2
export const ROLL_MODE_STOP = 0x00; // doc 04 §4.2 [S1]
export const ROLL_MODE_GO = 0x01; // doc 04 §4.2 [S1]
export const ROLL_MODE_CALIBRATE = 0x02; // doc 04 §4.2 [S1]
export const ROLL_FORWARD = 0x00; // doc 04 §4.2 [S1]
export const ROLL_REVERSE = 0x01; // doc 04 §4.2 [S1]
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

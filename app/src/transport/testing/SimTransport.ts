import {
  CID_CONFIGURE_COLLISION, CID_CONFIGURE_LOCATOR, CID_GET_POWER_STATE, CID_ROLL,
  CID_SET_DATA_STREAMING, CID_SET_HEADING, DID_CORE, DID_SPHERO, LOCATOR_CONFIG_DATA_LENGTH,
  MRSP, ROLL_MODE_STOP, ROLL_REVERSE, STREAM_CONFIG_DATA_LENGTH, WAKE_CHARACTERISTIC,
} from '../../protocol';
import { Simulator, type SimEvent } from '../../sim/Simulator';
import { FakeTransport, type FakeCommand, type FakeReply } from './FakeTransport';

export class SimTransport extends FakeTransport {
  private awake = false;

  constructor(readonly simulator: Simulator) {
    super({
      devices: [{ id: 'bb8-sim', name: 'BB-SIM', rssi: -40 }],
      respond: command => applyCommand(simulator, command),
    });
  }

  override async write(service: string, characteristic: string, data: Uint8Array) {
    const result = await super.write(service, characteristic, data);
    if (result.ok && characteristic === WAKE_CHARACTERISTIC) this.awake = true;
    return result;
  }

  override dropLink() {
    this.awake = false;
    this.simulator.roll(0, 0, false); // stop on disconnect (doc 04 §4.2)
    super.dropLink();
  }

  override async disconnect() {
    this.awake = false;
    this.simulator.roll(0, 0, false);
    await super.disconnect();
  }

  step(dtMs: number): SimEvent[] {
    const events = this.simulator.step(dtMs, this.awake);
    if (this.awake) {
      for (const { rx } of events) {
        if (!rx) continue;
        for (let i = 0; i < rx.length; i += this.mtu - 3) this.inject(rx.subarray(i, i + this.mtu - 3));
      }
    }
    return events;
  }
}

const BAD_FORMAT = { mrsp: MRSP.INCORRECT_FORMAT };

function applyCommand(sim: Simulator, { did, cid, data }: FakeCommand): FakeReply | undefined {
  if (did === DID_CORE && cid === CID_GET_POWER_STATE) {
    // doc 04 §4.1: >2B3H, synthetic battery in state 2 (OK).
    return { data: Uint8Array.of(1, 2, 0x01, 0x90, 0, 0, 0, 0) };
  }
  if (did !== DID_SPHERO) return;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  switch (cid) {
    case CID_ROLL:
      if (data.length !== 5) return BAD_FORMAT;
      sim.roll(view.getUint8(0) * (view.getUint8(4) === ROLL_REVERSE ? -1 : 1),
        view.getUint16(1), view.getUint8(3) !== ROLL_MODE_STOP);
      break;
    case CID_SET_HEADING:
      if (data.length !== 2) return BAD_FORMAT;
      sim.setHeading(view.getUint16(0));
      break;
    case CID_SET_DATA_STREAMING:
      if (data.length !== STREAM_CONFIG_DATA_LENGTH) return BAD_FORMAT;
      if (!sim.configureStreaming({
        n: view.getUint16(0), m: view.getUint16(2), mask: view.getUint32(4), pcnt: view.getUint8(8), mask2: view.getUint32(9),
      })) return { mrsp: MRSP.INVALID_PARAMETER };
      break;
    case CID_CONFIGURE_COLLISION:
      if (data.length !== 6) return BAD_FORMAT;
      sim.configureCollision({
        meth: view.getUint8(0), xt: view.getUint8(1), xspd: view.getUint8(2),
        yt: view.getUint8(3), yspd: view.getUint8(4), dead: view.getUint8(5),
      });
      break;
    case CID_CONFIGURE_LOCATOR:
      if (data.length !== LOCATOR_CONFIG_DATA_LENGTH) return BAD_FORMAT;
      sim.resetLocator(view.getInt16(1), view.getInt16(3));
      break;
  }
}

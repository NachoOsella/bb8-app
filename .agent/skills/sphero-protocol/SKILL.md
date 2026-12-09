---
name: sphero-protocol
description: Build, parse, and debug Sphero v1 API packets for the BB-8 (FF FF, checksum, SEQ, DID/CID, responses, asynchronous messages, streaming, collisions, locator). Use when working on app/src/protocol/, adding a command, decoding session bytes, or reviewing a protocol change.
metadata:
  project: bb8-app
  docs: docs/04-sphero-v1-protocol.md
---

# Sphero v1 protocol (BB-8)

The source of truth is [`docs/04-sphero-v1-protocol.md`](../../../docs/04-sphero-v1-protocol.md). This skill describes the procedure; do not copy its tables elsewhere.

## Rules

1. **API v1, not v2.** Commands `FF <SOP2> DID CID SEQ DLEN DATA CHK`; responses `FF FF MRSP SEQ DLEN DATA CHK`; asynchronous messages `FF FE ID DLEN_MSB DLEN_LSB DATA CHK`. If you see `8D`/`D8`, it is documentation for another robot: discard it.
2. **Big-endian** for all multibyte integers.
3. **DLEN = len(DATA) + 1.**
4. **CHK = `0xFF − (sum & 0xFF)`** over DID…DATA (command), MRSP…DATA (response), or ID…DATA (asynchronous message).
5. **Never invent a value.** If doc 04 does not have it, find it in its sources ([S1]–[S9]), add it with the source, and mark its status (VERIFIED/CONFLICT/UNVERIFIED). If sources conflict, add it to "Discrepancies" and `docs/15-open-questions-risks.md`.
6. `protocol/` is **pure**: no BLE, React, timers, or `Date.now()`.
7. **`roll` (and `stop`, rotate) use `SOP2 = FE`**, without a response; everything else uses `FF` (ADR-016). The checksum does not change: SOP is not included in the sum.
8. The `Collector` validates `dlen` (`1 ≤ dlen ≤ 256`) before waiting for bytes; otherwise it resynchronizes by finding the next `FF FF`/`FF FE`.
9. `set main LED` uses **3 bytes** (D5); never repeatedly send `FLAG = 01` (it writes flash).
10. Rotate in place = `roll` with `speed 0` and `mode 1` (GO), not `mode 0`.

## Adding a command

1. Find the DID, CID, and DATA format in doc 04 §4 (or add them with a source).
2. Add a named constant and source comment in `constants.ts`:
   ```ts
   export const CID_SET_BACK_LED = 0x21; // doc 04 §4.2 [S1]
   ```
3. Add a typed builder in `commands.ts` that validates ranges (for example, `heading` 0–359, `speed` 0–255) and returns `Result`.
4. If the command has response data, add a parser in `responses.ts`.
5. Test: **add one row** to the exact-byte table test (calculated by hand and documented). Do not create a test file per command or test range validation (critical-test policy, doc 12).

## Decoding a new asynchronous message

1. Find its ID and format in doc 04 §8–9.
2. Add a parser in `async.ts` that takes a packet already validated by `Collector` and returns a typed event.
3. Add one test with hand-built DATA containing **a negative value** (signed int16): this is the typical silent error.

## Streaming

- Field order is **MASK in descending bit order, then MASK2 in descending bit order**; each field is a signed int16 BE.
- Implement `fieldsForMasks(mask, mask2)` once and use it to decode and describe the configuration in the session header.
- Critical test: a streaming packet with the doc 04 §6.5 configuration decodes into the 8 expected values (covers field order and signedness together).

## Debugging session bytes

1. Take the `rx`/`tx` lines from the NDJSON (doc 11).
2. Feed them to `Collector` in a test or script in `tools/`.
3. Check the checksum; if it fails, check whether a packet was split between two `rx` entries (normal) or there were stray bytes before `FF`.

## Reviewing a protocol change (independent reviewer)

Checklist:

- [ ] Every DID/CID/offset matches doc 04, and the doc cites its source.
- [ ] The new case is in the exact-byte table test (and no excess tests were added).
- [ ] No magic values outside `constants.ts`.
- [ ] Signed integers are read as signed.
- [ ] No imports from outside `shared/`.

## Verified examples (also in doc 04 §3.5)

| Command | Bytes |
|---|---|
| Red LED, SEQ 0 | `FF FF 02 20 00 04 FF 00 00 DA` |
| Roll 128 @ 90°, GO, SEQ 1 (with response) | `FF FF 02 30 01 06 80 00 5A 01 00 EB` |
| Same without response (as sent) | `FF FE 02 30 01 06 80 00 5A 01 00 EB` |
| Ping, SEQ 2 | `FF FF 00 01 02 01 FB` |

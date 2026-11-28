#pragma once
/**
 * Commands from the Raspberry Pi (same USB CDC serial as telemetry, one ASCII line each,
 * terminated by \n or \r\n):
 *
 *   HB             heartbeat, sent by the Pi every 2 s. No reply.
 *   LOAD ON <id>   switch the load bank MOSFET (GPIO7) ON. <id> = 1..32 chars [A-Za-z0-9._:-].
 *                  Refused whenever a load failsafe would cut it at once (reason = the failsafe
 *                  name, see lib/bv_core/load_safety.h), e.g. NO_HEARTBEAT, CRITICAL_ALARM,
 *                  PACK_CUTOFF, HEATSINK_PROBE_MISSING.
 *   LOAD OFF       switch the load OFF (always accepted).
 *   STATUS         reply with the status line (I2C scan, DS18B20 ROMs and roles, INA226
 *                  calibration, ACS758 zero, DALY link counters). Also sent at boot and every
 *                  kStatusIntervalMs.
 *
 * Replies (single JSON line, the backend ignores lines that are not telemetry):
 *   {"type":"ack","cmd":"LOAD_ON","id":"<id>","ok":true}
 *   {"type":"ack","cmd":"LOAD_ON","ok":false,"reason":"NO_HEARTBEAT"}
 *   {"type":"ack","cmd":"LOAD_OFF","ok":true}
 *   {"type":"ack","cmd":"UNKNOWN","ok":false,"reason":"UNKNOWN_COMMAND"}
 * Unsolicited, when the firmware cuts the load by itself (failsafes, independent of the Pi):
 *   {"type":"event","event":"LOAD_FORCED_OFF","id":"<id>","reason":"PACK_CUTOFF","cutoff":true}
 *   reasons: HEATSINK_CRITICAL, CRITICAL_ALARM, HEARTBEAT_TIMEOUT, HEATSINK_PROBE_MISSING,
 *            GROUP_CUTOFF, PACK_CUTOFF. "cutoff":true marks the normal end of a discharge
 *            (GROUP_CUTOFF, PACK_CUTOFF); the backend then reports the test COMPLETED.
 *
 * The load is OFF at boot. Cutting the load is an extra safety measure; the DALY BMS remains the
 * only protection authority.
 */
#include <stdint.h>

#include "load_safety.h"

namespace control {

void begin();  // drives the load gate OFF; call first in setup()
// Reads pending command bytes without blocking and executes complete lines. `in` = the latest
// failsafe inputs (heartbeatLost is filled in here).
void pollSerial(uint32_t nowMs, const safety::Inputs& in);
// Forces the load OFF when any failsafe trips. Call every loop.
void enforceSafety(uint32_t nowMs, const safety::Inputs& in);
bool loadOn();
uint32_t loadOnSinceMs();
bool heartbeatLost(uint32_t nowMs);
// True once after a STATUS command.
bool takeStatusRequest();

}  // namespace control

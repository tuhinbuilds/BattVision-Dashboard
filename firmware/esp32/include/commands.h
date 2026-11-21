#pragma once
/**
 * Commands from the Raspberry Pi (same USB CDC serial as telemetry, one ASCII line each,
 * terminated by \n or \r\n):
 *
 *   HB             heartbeat, sent by the Pi every 2 s. No reply.
 *   LOAD ON <id>   switch the load bank MOSFET (GPIO7) ON. <id> = 1..32 chars [A-Za-z0-9._:-].
 *                  Refused while a CRITICAL local alarm is active or without a heartbeat in the
 *                  last 10 s.
 *   LOAD OFF       switch the load OFF (always accepted).
 *
 * Replies (single JSON line, the backend ignores lines that are not telemetry):
 *   {"type":"ack","cmd":"LOAD_ON","id":"<id>","ok":true}
 *   {"type":"ack","cmd":"LOAD_ON","ok":false,"reason":"NO_HEARTBEAT"}
 *   {"type":"ack","cmd":"LOAD_OFF","ok":true}
 *   {"type":"ack","cmd":"UNKNOWN","ok":false,"reason":"UNKNOWN_COMMAND"}
 * Unsolicited, when the firmware cuts the load by itself:
 *   {"type":"event","event":"LOAD_FORCED_OFF","id":"<id>","reason":"CRITICAL_ALARM"}
 *   reasons: CRITICAL_ALARM, HEARTBEAT_TIMEOUT
 *
 * The load is OFF at boot. Cutting the load is an extra safety measure; the DALY BMS remains the
 * only protection authority.
 */
#include <stdint.h>

namespace control {

void begin();  // drives the load gate OFF; call first in setup()
// Reads pending command bytes without blocking and executes complete lines.
void pollSerial(uint32_t nowMs, bool criticalActive);
// Forces the load OFF on a critical alarm or a heartbeat timeout. Call every loop.
void enforceSafety(uint32_t nowMs, bool criticalActive);
bool loadOn();
bool heartbeatLost(uint32_t nowMs);

}  // namespace control

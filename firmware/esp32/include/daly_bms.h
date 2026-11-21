#pragma once
/**
 * DALY Smart BMS 4S UART client (Serial1, GPIO15 TX / GPIO16 RX, PROVISIONAL pins).
 *
 * STUB STATUS: the frame format and byte layouts follow the commonly published DALY UART
 * protocol. TODO(hardware): confirm command IDs, byte layout, reply address, baud (9600 typical)
 * and UART logic level (level shifter if the DALY port is not 3.3 V) against the real BMS.
 *
 * The DALY BMS is the ONLY protection authority. This module only reads it.
 * Every field stays null until a frame with a correct checksum has been received, and goes back
 * to null when no valid frame for that field arrived for kBmsStaleMs (5 s).
 */
#include <stdint.h>

#include "board_config.h"
#include "telemetry_packet.h"

namespace daly {

constexpr int kFailureByteCount = 7;

struct Snapshot {
  bool linkOk = false;  // a valid frame (any data id) within the last 5 s
  OptionalFloat cellVoltages[bv_config::kSeriesCount];  // V
  OptionalFloat soc;                                     // %
  OptionalBool chargeMos;
  OptionalBool dischargeMos;
  OptionalInt cycles;
  OptionalFloat ntc[bv_config::kBmsNtcCount];  // degC
  bool failureValid = false;                   // failure bytes are fresh
  uint8_t failure[kFailureByteCount] = {0, 0, 0, 0, 0, 0, 0};
};

void begin();
// Non-blocking: drains the UART and sends the next request when its slot is due. Call every loop.
void poll(uint32_t nowMs);
void snapshot(Snapshot& out, uint32_t nowMs);
// Monotonic count of frames that passed the checksum (used to tell whether the BMS answered).
uint32_t validFrameCount();
// Name of a 0x98 failure bit, or nullptr if the bit is reserved/unknown.
const char* failureBitName(uint8_t byteIndex, uint8_t bit);

}  // namespace daly

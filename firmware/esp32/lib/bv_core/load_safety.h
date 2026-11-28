#pragma once
/**
 * Firmware-side load failsafes, independent of the Raspberry Pi. Pure logic (host-tested in
 * test/test_core). The firmware calls evaluate() every loop while the load is on, and before
 * accepting LOAD ON. Limits come from board_config.h (firmware.load_failsafe in
 * shared/hardware.json).
 *
 *   HEATSINK_CRITICAL       T3 >= kLoadCutHeatsinkC
 *   CRITICAL_ALARM          any local CRITICAL alarm except under-voltage (the 2.60 V critical
 *                           level sits above the 2.5 V cut-off, as in the backend: a capacity
 *                           test must be able to reach the cut-off)
 *   HEARTBEAT_TIMEOUT       no HB from the Pi for kPiHeartbeatTimeoutMs
 *   HEATSINK_PROBE_MISSING  T3 has no valid reading for kLoadCutHeatsinkMissingMs while loaded
 *   GROUP_CUTOFF            any DALY group voltage < kLoadCutGroupVoltageV (fresh data only)
 *   PACK_CUTOFF             pack < kLoadCutPackVoltageV (INA226, else DALY total voltage)
 *
 * GROUP_CUTOFF and PACK_CUTOFF are the normal end of a full discharge (isCutoff()); the backend
 * reports such a test as COMPLETED. The DALY BMS remains the only protection authority.
 */
#include <stdint.h>

#include "board_config.h"
#include "telemetry_packet.h"

namespace safety {

enum class CutReason : uint8_t {
  kNone = 0,
  kHeatsinkCritical,
  kCriticalAlarm,
  kHeartbeatTimeout,
  kHeatsinkProbeMissing,
  kGroupCutoff,
  kPackCutoff,
};

struct Inputs {
  bool heartbeatLost = false;
  OptionalFloat inaPackVoltage;                          // primary pack voltage
  OptionalFloat dalyPackVoltage;                         // fallback when the INA226 is missing
  OptionalFloat dalyGroups[bv_config::kSeriesCount];     // fresh DALY group voltages only
  OptionalFloat heatsinkC;                               // T3
  uint32_t heatsinkMissingMs = 0;                        // time T3 has been missing while loaded
  bool criticalAlarmExceptUnderVoltage = false;
};

struct Limits {
  float packCutoffV = bv_config::kLoadCutPackVoltageV;
  float groupCutoffV = bv_config::kLoadCutGroupVoltageV;
  float heatsinkCutC = bv_config::kLoadCutHeatsinkC;
  uint32_t heatsinkMissingMs = bv_config::kLoadCutHeatsinkMissingMs;
  bool cutOnHeatsinkMissing = bv_config::kLoadCutOnHeatsinkProbeMissing;
};

// The first reason that requires the load OFF, or kNone.
CutReason evaluate(const Inputs& in, const Limits& limits = Limits());
const char* reasonName(CutReason reason);  // e.g. "PACK_CUTOFF"; nullptr for kNone
bool isCutoff(CutReason reason);           // normal end of discharge, not a fault

}  // namespace safety

#pragma once
/**
 * Sensor bring-up logic, pure C++ (host-tested in test/test_core):
 *   - INA226 calibration from the ONE shunt value in board_config.h
 *   - ACS758 zero-current calibration at boot (load off)
 *   - DS18B20 role mapping (T1..T4) by 64-bit ROM id
 */
#include <stdint.h>

#include "board_config.h"
#include "telemetry_packet.h"

namespace bringup {

// ------------------------------------------------------------------------------ INA226
struct Ina226Calibration {
  bool valid = false;         // false for a zero / negative / non-finite shunt
  float shuntOhms = 0.0f;
  float fullScaleA = 0.0f;    // shunt full scale / shunt resistance
  float rangeA = 0.0f;        // calibrated range: min(max expected, 98 % of full scale)
  float currentLsbA = 0.0f;   // rangeA / 2^15 (datasheet)
  uint16_t calRegister = 0;   // 0.00512 / (currentLsb * shunt), 15 bits (datasheet)
  bool belowRequired = false; // full scale < the required range (boot warning)
};

Ina226Calibration ina226Calibration(float shuntOhms = bv_config::kIna226ShuntOhms,
                                    float shuntFullScaleV = bv_config::kIna226ShuntFullScaleV,
                                    float maxExpectedA = bv_config::kIna226MaxExpectedCurrentA,
                                    float minRequiredA = bv_config::kIna226MinRequiredRangeA);

// ------------------------------------------------------------------------------ ACS758
enum class ZeroStatus : uint8_t {
  kCalibrated = 0,
  kSkippedNoIna,           // the INA226 cannot confirm that no current flows
  kSkippedCurrentFlowing,  // the INA226 sees current (charger connected?)
  kRejectedOutOfRange,     // mean too far from the nominal zero (wiring / supply?)
  kRejectedNoisy,          // samples spread too much
  kNoSamples,              // ADS1115 gave no reading
};
const char* zeroStatusName(ZeroStatus s);

struct AcsZeroResult {
  ZeroStatus status = ZeroStatus::kNoSamples;
  float zeroV = bv_config::kAcs758ZeroOffsetV;  // the zero in use (nominal unless calibrated)
  float meanV = 0.0f;
  float spreadV = 0.0f;
  int samples = 0;
  OptionalFloat inaCurrentA;
};

// sensorV = ACS758 output voltages (after undoing the divider), n samples, load OFF.
AcsZeroResult acs758Zero(const float* sensorV, int n, const OptionalFloat& inaCurrentA,
                         float nominalZeroV = bv_config::kAcs758ZeroOffsetV,
                         float toleranceV = bv_config::kAcs758ZeroToleranceV,
                         float maxSpreadV = bv_config::kAcs758ZeroMaxSpreadV,
                         float maxInaCurrentA = bv_config::kAcs758ZeroCalMaxInaCurrentA);

// ------------------------------------------------------------------------------ DS18B20
enum class RoleSource : uint8_t { kMissing = 0, kPinned, kDiscovery };
const char* roleSourceName(RoleSource s);

struct RoleAssignment {
  uint8_t rom[bv_config::kTempProbeCount][8] = {};
  RoleSource source[bv_config::kTempProbeCount] = {};
  bool present[bv_config::kTempProbeCount] = {};  // the ROM was found on the bus at boot
};

bool romIsZero(const uint8_t rom[8]);
// Pinned ROMs (all-zero = unpinned) take their role whether present or not; with
// allowDiscovery, unpinned roles take the remaining found ROMs in bus order.
RoleAssignment assignRoles(const uint8_t configured[][8], const uint8_t found[][8], int foundCount,
                           bool allowDiscovery = bv_config::kTempAllowDiscoveryOrder);
// "28FF641E8C160321" (16 hex digits + NUL).
void formatRom(const uint8_t rom[8], char out[17]);

}  // namespace bringup

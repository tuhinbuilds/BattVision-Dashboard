#pragma once
/**
 * Local sensor acquisition: INA226 (pack V + primary current), ADS1115 (B1..B3 taps + ACS758),
 * MPU6050 (accel/gyro), 4 x DS18B20 (TEMP-01..TEMP-04).
 *
 * Every value is an OptionalFloat: null on driver failure, out-of-range value, or a stuck raw
 * value (see sensors.cpp for where the stuck check is and is not applied).
 */
#include <stdint.h>

#include "board_config.h"
#include "bringup.h"
#include "telemetry_packet.h"

namespace sensor_io {

// Bit positions in Readings::faults. Names (for error_flags) come from faultName().
enum FaultBit : uint8_t {
  FAULT_INA226_FAIL = 0,
  FAULT_INA226_V_RANGE,
  FAULT_INA226_I_RANGE,
  FAULT_ADS1115_FAIL,
  FAULT_ADS1115_A0_STUCK,
  FAULT_ADS1115_A1_STUCK,
  FAULT_ADS1115_A2_STUCK,
  FAULT_ADS1115_A3_STUCK,
  FAULT_ADS1115_SATURATED,
  FAULT_TAP_RANGE,
  FAULT_ACS758_RANGE,
  FAULT_G1_RANGE,
  FAULT_G2_RANGE,
  FAULT_G3_RANGE,
  FAULT_G4_RANGE,
  FAULT_MPU6050_FAIL,
  FAULT_MPU6050_STUCK,
  FAULT_MPU6050_RANGE,
  FAULT_TEMP1_MISSING,
  FAULT_TEMP2_MISSING,
  FAULT_TEMP3_MISSING,
  FAULT_TEMP4_MISSING,
  FAULT_TEMP_RANGE,
  FAULT_COUNT
};
static_assert(FAULT_COUNT <= 32, "faults bitmask is 32 bits");

struct Readings {
  OptionalFloat packVoltage;                          // INA226 bus voltage, V
  OptionalFloat packCurrent;                          // INA226, A, + = discharge
  OptionalFloat taps[bv_config::kAdsTapCount];        // B1, B2, B3 tap voltages, V
  OptionalFloat currentAcs758;                        // A, + = discharge (cross-check)
  OptionalFloat groups[bv_config::kSeriesCount];      // G1..G4, V
  OptionalFloat temps[bv_config::kTempProbeCount];    // TEMP-01..TEMP-04, degC
  OptionalFloat accel[3];                             // g
  OptionalFloat gyro[3];                              // deg/s
  uint32_t faults = 0;                                // bitmask of FaultBit
  uint8_t successfulReads = 0;                        // measured values that passed validation

  void setFault(FaultBit bit) { faults |= (1UL << bit); }
};

// What the sensors looked like at boot, for the status line (packet.cpp serializeStatus).
constexpr int kMaxReportedI2c = 16;
constexpr int kMaxReportedProbes = 8;
struct BootInfo {
  uint8_t i2cFound[kMaxReportedI2c] = {};
  int i2cCount = 0;                       // devices that answered (may exceed the list)
  bool inaPresent = false, adsPresent = false, mpuPresent = false;
  bringup::Ina226Calibration ina;
  bringup::AcsZeroResult acsZero;
  uint8_t probeFound[kMaxReportedProbes][8] = {};
  int probeCount = 0;                     // DS18B20 found on the bus (may exceed the list)
  bringup::RoleAssignment roles;
};

void begin();  // I2C scan, sensor init, DS18B20 discovery and role mapping
// ACS758 zero-current calibration. Call once at boot, with the load OFF (control::begin()).
void calibrateAcs758Zero(uint32_t nowMs);
// Reads every sensor once (blocking for ~50 ms of I2C/1-Wire traffic). Call at 1 Hz.
void read(Readings& out, uint32_t nowMs);
const char* faultName(uint8_t bit);
const BootInfo& bootInfo();

}  // namespace sensor_io

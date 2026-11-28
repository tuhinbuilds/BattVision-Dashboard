#include "sensors.h"

#include <Arduino.h>
#include <Wire.h>
#include <string.h>

#include <Adafruit_ADS1X15.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>
#include <DallasTemperature.h>
#include <INA226.h>
#include <OneWire.h>

namespace sensor_io {
namespace {

using namespace bv_config;

const char* const kFaultNames[FAULT_COUNT] = {
    "INA226_FAIL",      "INA226_V_RANGE",   "INA226_I_RANGE",   "ADS1115_FAIL",
    "ADS1115_A0_STUCK", "ADS1115_A1_STUCK", "ADS1115_A2_STUCK", "ADS1115_A3_STUCK",
    "ADS1115_SATURATED", "TAP_RANGE",       "ACS758_RANGE",     "G1_RANGE",
    "G2_RANGE",         "G3_RANGE",         "G4_RANGE",         "MPU6050_FAIL",
    "MPU6050_STUCK",    "MPU6050_RANGE",    "TEMP-01_MISSING",  "TEMP-02_MISSING",
    "TEMP-03_MISSING",  "TEMP-04_MISSING",  "TEMP_RANGE",
};

constexpr float kStandardGravity = 9.80665f;  // m/s^2 per g
constexpr float kRadToDeg = 57.2957795f;
constexpr float kDs18b20PowerOnResetC = 85.0f;

/**
 * Stuck-sensor detector: reports "stuck" once the RAW reading has been bit-identical for
 * kSensorStuckMs (60 s). A single identical sample never flags; any change resets the timer.
 *
 * Where it is applied, and why:
 *  - ADS1115 A0..A3 (raw int16 counts): at 125 uV/LSB the analog noise of the dividers and the
 *    ACS758 Hall output makes the code flicker by a few LSB, so 60 s of an identical code means a
 *    frozen ADC/bus. Disable with kStuckCheckAdsEnabled if a bench test shows false positives.
 *  - MPU6050 (all 6 raw axes together): MEMS noise always moves at least one axis.
 * Where it is NOT applied, because it would false-alarm on a healthy sensor:
 *  - DS18B20: a probe at rest legitimately reports the same 0.0625 degC step for minutes.
 *  - INA226 current: at 0 A (idle pack) the shunt register legitimately reads exactly 0.
 *  - INA226 bus voltage: 1.25 mV/LSB, a rested pack can sit on one code for a long time.
 */
class StuckDetector {
 public:
  bool update(const void* raw, size_t len, uint32_t nowMs) {
    if (len > sizeof(last_)) len = sizeof(last_);
    if (!has_ || len != len_ || memcmp(raw, last_, len) != 0) {
      memcpy(last_, raw, len);
      len_ = len;
      has_ = true;
      sinceMs_ = nowMs;
      return false;
    }
    return (uint32_t)(nowMs - sinceMs_) >= kSensorStuckMs;
  }
  void reset() { has_ = false; }

 private:
  uint8_t last_[24] = {0};
  size_t len_ = 0;
  bool has_ = false;
  uint32_t sinceMs_ = 0;
};

// Re-initialisation bookkeeping for one I2C device.
struct DeviceState {
  bool ready = false;
  bool attempted = false;
  uint32_t lastAttemptMs = 0;
};

INA226 gIna(kIna226Address, &Wire);
Adafruit_ADS1115 gAds;
Adafruit_MPU6050 gMpu;
OneWire gOneWire(kOneWirePin);
DallasTemperature gDallas(&gOneWire);

DeviceState gInaState;
DeviceState gAdsState;
DeviceState gMpuState;
StuckDetector gAdsStuck[4];
StuckDetector gMpuStuck;

BootInfo gBoot;
float gAcsZeroV = kAcs758ZeroOffsetV;  // replaced by the boot calibration when it is accepted

DeviceAddress gProbeAddr[kTempProbeCount];
bool gProbeAssigned[kTempProbeCount] = {false, false, false, false};
bool gAnyProbeAssigned = false;
bool gConversionPending = false;
uint32_t gConversionStartMs = 0;
uint32_t gLastDiscoveryMs = 0;

const uint16_t kAdsMux[4] = {ADS1X15_REG_CONFIG_MUX_SINGLE_0, ADS1X15_REG_CONFIG_MUX_SINGLE_1,
                             ADS1X15_REG_CONFIG_MUX_SINGLE_2, ADS1X15_REG_CONFIG_MUX_SINGLE_3};

bool inRange(float v, float lo, float hi) { return std::isfinite(v) && v >= lo && v <= hi; }

bool i2cPresent(uint8_t address) {
  Wire.beginTransmission(address);
  return Wire.endTransmission() == 0;
}

// Returns true if the device is usable now. A lost device is re-initialised at most every
// kSensorRetryIntervalMs so an absent sensor does not cost bus time every cycle.
bool ensureReady(DeviceState& s, uint8_t address, uint32_t nowMs, bool (*init)()) {
  if (s.ready) {
    if (i2cPresent(address)) return true;
    s.ready = false;
  }
  if (!s.attempted || (uint32_t)(nowMs - s.lastAttemptMs) >= kSensorRetryIntervalMs) {
    s.attempted = true;
    s.lastAttemptMs = nowMs;
    s.ready = init();
  }
  return s.ready;
}

// ------------------------------------------------------------------------------ INA226
bool initIna() {
  if (!gIna.begin()) return false;
  // ONE place for the shunt: bringup::ina226Calibration derives the range from kIna226ShuntOhms
  // (capped by the shunt full scale; see the board_config.h warning).
  const bringup::Ina226Calibration cal = bringup::ina226Calibration();
  gBoot.ina = cal;
  if (!cal.valid) return false;
  if (gIna.setMaxCurrentShunt(cal.rangeA, kIna226ShuntOhms) != 0) return false;
  gIna.setAverage(INA226_16_SAMPLES);
  return true;
}

void readIna(Readings& r, uint32_t nowMs) {
  if (!ensureReady(gInaState, kIna226Address, nowMs, initIna)) {
    r.setFault(FAULT_INA226_FAIL);
    return;
  }
  const float v = gIna.getBusVoltage();
  const float i = gIna.getCurrent() * kIna226CurrentSign;
  if (inRange(v, kPackVoltageMinV, kPackVoltageMaxV)) {
    r.packVoltage.set(v);
    ++r.successfulReads;
  } else {
    r.setFault(FAULT_INA226_V_RANGE);
  }
  if (inRange(i, kPackCurrentMinA, kPackCurrentMaxA)) {
    r.packCurrent.set(i);
    ++r.successfulReads;
  } else {
    r.setFault(FAULT_INA226_I_RANGE);
  }
}

// ------------------------------------------------------------------------------ ADS1115
bool initAds() {
  if (!gAds.begin(kAds1115Address, &Wire)) return false;
  gAds.setGain(GAIN_ONE);  // +/-4.096 V full scale, 125 uV/LSB
  return true;
}

// Single-shot conversion with a timeout (the library's readADC_SingleEnded() waits forever).
bool adsReadChannel(uint8_t channel, int16_t& raw) {
  gAds.startADCReading(kAdsMux[channel], /*continuous=*/false);
  const uint32_t t0 = millis();
  while (!gAds.conversionComplete()) {
    if ((uint32_t)(millis() - t0) > kAdsConversionTimeoutMs) return false;
    delay(1);
  }
  raw = gAds.getLastConversionResults();
  return true;
}

void resetAdsStuck() {
  for (int ch = 0; ch < 4; ++ch) gAdsStuck[ch].reset();
}

void readAds(Readings& r, uint32_t nowMs) {
  if (!ensureReady(gAdsState, kAds1115Address, nowMs, initAds)) {
    r.setFault(FAULT_ADS1115_FAIL);
    resetAdsStuck();
    return;
  }

  float adcV[4] = {0.0f, 0.0f, 0.0f, 0.0f};
  bool ok[4] = {false, false, false, false};
  for (uint8_t ch = 0; ch < 4; ++ch) {
    int16_t raw = 0;
    if (!adsReadChannel(ch, raw)) {
      r.setFault(FAULT_ADS1115_FAIL);
      gAdsState.ready = false;  // re-probe the device next time
      resetAdsStuck();
      return;
    }
    if (raw >= 32767 || raw <= -32768) {  // clipped at full scale: value unknown
      r.setFault(FAULT_ADS1115_SATURATED);
      gAdsStuck[ch].reset();
      continue;
    }
    if (kStuckCheckAdsEnabled && gAdsStuck[ch].update(&raw, sizeof(raw), nowMs)) {
      r.setFault(static_cast<FaultBit>(FAULT_ADS1115_A0_STUCK + ch));
      continue;
    }
    adcV[ch] = gAds.computeVolts(raw);
    ok[ch] = true;
  }

  // A0..A2: series taps B1..B3 (tap k sits on k+1 cells, so its bound is (k+1) x cell max).
  for (int k = 0; k < kAdsTapCount; ++k) {
    if (!ok[k]) continue;
    const float v = adcV[k] * kAdsTapDividerRatio[k];
    if (inRange(v, kCellVoltageMinV, kCellVoltageMaxV * (k + 1))) {
      r.taps[k].set(v);
      ++r.successfulReads;
    } else {
      r.setFault(FAULT_TAP_RANGE);
    }
  }

  // A3: ACS758-50B output through the x2/3 divider.
  if (ok[3]) {
    const float sensorV = adcV[3] * kAcs758DividerRatio;
    const float i = kAcs758CurrentSign * (sensorV - gAcsZeroV) / kAcs758SensitivityVPerA;
    if (inRange(i, kPackCurrentMinA, kPackCurrentMaxA)) {
      r.currentAcs758.set(i);
      ++r.successfulReads;
    } else {
      r.setFault(FAULT_ACS758_RANGE);
    }
  }
}

// G1 = B1, G2 = B2 - B1, G3 = B3 - B2, G4 = pack - B3. Null if any input is null.
void computeGroups(Readings& r) {
  const OptionalFloat* upper[kSeriesCount] = {&r.taps[0], &r.taps[1], &r.taps[2], &r.packVoltage};
  const OptionalFloat* lower[kSeriesCount] = {nullptr, &r.taps[0], &r.taps[1], &r.taps[2]};
  for (int g = 0; g < kSeriesCount; ++g) {
    if (!upper[g]->valid) continue;
    if (lower[g] != nullptr && !lower[g]->valid) continue;
    const float v = upper[g]->value - (lower[g] != nullptr ? lower[g]->value : 0.0f);
    if (inRange(v, kCellVoltageMinV, kCellVoltageMaxV)) {
      r.groups[g].set(v);
    } else {
      r.setFault(static_cast<FaultBit>(FAULT_G1_RANGE + g));
    }
  }
}

// ------------------------------------------------------------------------------ MPU6050
bool initMpu() {
  // TODO(hardware): Adafruit_MPU6050::begin() requires WHO_AM_I == 0x68; some clone modules
  // (MPU6500/MPU9250 parts) report another ID and will be reported as MPU6050_FAIL.
  if (!gMpu.begin(kMpu6050Address, &Wire)) return false;
  gMpu.setAccelerometerRange(MPU6050_RANGE_8_G);
  gMpu.setGyroRange(MPU6050_RANGE_500_DEG);
  gMpu.setFilterBandwidth(MPU6050_BAND_21_HZ);
  return true;
}

void readMpu(Readings& r, uint32_t nowMs) {
  if (!ensureReady(gMpuState, kMpu6050Address, nowMs, initMpu)) {
    r.setFault(FAULT_MPU6050_FAIL);
    gMpuStuck.reset();
    return;
  }
  sensors_event_t a;
  sensors_event_t g;
  sensors_event_t t;
  if (!gMpu.getEvent(&a, &g, &t)) {
    r.setFault(FAULT_MPU6050_FAIL);
    gMpuStuck.reset();
    return;
  }
  // Converted floats are a deterministic function of the raw registers, so bit-identical floats
  // mean bit-identical raw samples.
  const float raw[6] = {a.acceleration.x, a.acceleration.y, a.acceleration.z,
                        g.gyro.x,         g.gyro.y,         g.gyro.z};
  if (kStuckCheckMpuEnabled && gMpuStuck.update(raw, sizeof(raw), nowMs)) {
    r.setFault(FAULT_MPU6050_STUCK);
    return;
  }
  for (int axis = 0; axis < 3; ++axis) {
    const float accelG = raw[axis] / kStandardGravity;
    const float gyroDps = raw[3 + axis] * kRadToDeg;
    if (inRange(accelG, -kAccelMaxG, kAccelMaxG)) {
      r.accel[axis].set(accelG);
      ++r.successfulReads;
    } else {
      r.setFault(FAULT_MPU6050_RANGE);
    }
    if (inRange(gyroDps, -kGyroMaxDps, kGyroMaxDps)) {
      r.gyro[axis].set(gyroDps);
      ++r.successfulReads;
    } else {
      r.setFault(FAULT_MPU6050_RANGE);
    }
  }
}

// ------------------------------------------------------------------------------ DS18B20
// Roles by ROM id (board_config.h kTempProbeRom, all-zero = unpinned); unpinned roles take the
// remaining probes in 1-Wire discovery order only while kTempAllowDiscoveryOrder (bring-up).
// The mapping logic is bringup::assignRoles (host-tested).
void discoverProbes(uint32_t nowMs) {
  gLastDiscoveryMs = nowMs;
  gDallas.begin();
  gDallas.setResolution(kDs18b20ResolutionBits);
  gDallas.setWaitForConversion(false);  // non-blocking: read the result on the next cycle

  const uint8_t count = gDallas.getDeviceCount();
  uint8_t found[kMaxReportedProbes][8] = {};
  int n = 0;
  for (uint8_t i = 0; i < count && n < kMaxReportedProbes; ++i) {
    DeviceAddress addr;
    if (gDallas.getAddress(addr, i)) memcpy(found[n++], addr, 8);
  }
  gBoot.probeCount = count;
  memcpy(gBoot.probeFound, found, sizeof(found));

  gBoot.roles = bringup::assignRoles(kTempProbeRom, found, n, kTempAllowDiscoveryOrder);
  gAnyProbeAssigned = false;
  for (int role = 0; role < kTempProbeCount; ++role) {
    gProbeAssigned[role] = gBoot.roles.source[role] != bringup::RoleSource::kMissing;
    if (gProbeAssigned[role]) {
      memcpy(gProbeAddr[role], gBoot.roles.rom[role], 8);
      gAnyProbeAssigned = true;
    }
  }
  gConversionPending = false;
}

void requestConversion(uint32_t nowMs) {
  if (!gAnyProbeAssigned) return;
  gDallas.requestTemperatures();  // returns immediately (setWaitForConversion(false))
  gConversionPending = true;
  gConversionStartMs = nowMs;
}

void readTemps(Readings& r, uint32_t nowMs) {
  // The discovery-order mapping is kept stable once anything was found (re-running it could
  // swap roles, e.g. a cell probe taking the heatsink thresholds). Rediscover only while the
  // bus is empty. A probe that drops out and comes back is still read by its stored ROM.
  if (!gAnyProbeAssigned && (uint32_t)(nowMs - gLastDiscoveryMs) >= kTempRediscoveryMs) {
    discoverProbes(nowMs);
  }

  const bool conversionDone =
      gConversionPending && (uint32_t)(nowMs - gConversionStartMs) >= kDs18b20ConversionMs;

  for (int role = 0; role < kTempProbeCount; ++role) {
    const FaultBit missing = static_cast<FaultBit>(FAULT_TEMP1_MISSING + role);
    if (!gProbeAssigned[role]) {
      r.setFault(missing);
      continue;
    }
    if (!conversionDone) continue;  // first cycle after boot/discovery: no result yet (null)
    const float t = gDallas.getTempC(gProbeAddr[role]);
    // DEVICE_DISCONNECTED_C (-127): absent probe or CRC error.
    // 85.0 degC exactly is the DS18B20 power-on reset value (probe browned out / conversion
    // lost). Rejecting it may drop one genuine 85.0 sample on the heatsink probe; the next
    // sample (85.06 degC or more) is accepted.
    if (t == DEVICE_DISCONNECTED_C || t == kDs18b20PowerOnResetC) {
      r.setFault(missing);
      continue;
    }
    if (inRange(t, kTempMinC, kTempMaxC)) {
      r.temps[role].set(t);
      ++r.successfulReads;
    } else {
      r.setFault(FAULT_TEMP_RANGE);
    }
  }

  requestConversion(nowMs);  // result is read on the next 1 Hz cycle
}

}  // namespace

// Every 7-bit address that ACKs (0x08..0x77), for the boot status line.
void scanI2c() {
  gBoot.i2cCount = 0;
  for (uint8_t address = 0x08; address <= 0x77; ++address) {
    if (!i2cPresent(address)) continue;
    if (gBoot.i2cCount < kMaxReportedI2c) gBoot.i2cFound[gBoot.i2cCount] = address;
    ++gBoot.i2cCount;
  }
  gBoot.inaPresent = i2cPresent(kIna226Address);
  gBoot.adsPresent = i2cPresent(kAds1115Address);
  gBoot.mpuPresent = i2cPresent(kMpu6050Address);
}

void begin() {
  Wire.begin(kI2cSdaPin, kI2cSclPin);
  Wire.setClock(kI2cClockHz);
  Wire.setTimeOut(kI2cTimeoutMs);
  scanI2c();

  const uint32_t now = millis();
  gBoot.ina = bringup::ina226Calibration();  // reported even if the INA226 does not answer
  ensureReady(gInaState, kIna226Address, now, initIna);
  ensureReady(gAdsState, kAds1115Address, now, initAds);
  ensureReady(gMpuState, kMpu6050Address, now, initMpu);

  discoverProbes(now);
  requestConversion(now);
}

void calibrateAcs758Zero(uint32_t nowMs) {
  OptionalFloat inaCurrent;
  if (ensureReady(gInaState, kIna226Address, nowMs, initIna)) {
    inaCurrent.set(gIna.getCurrent() * kIna226CurrentSign);
  }
  float samples[kAcs758ZeroCalSamples];
  int n = 0;
  if (ensureReady(gAdsState, kAds1115Address, nowMs, initAds)) {
    for (int k = 0; k < kAcs758ZeroCalSamples; ++k) {
      int16_t raw = 0;
      if (!adsReadChannel(3, raw)) break;
      if (raw >= 32767 || raw <= -32768) continue;  // clipped: not a usable sample
      samples[n++] = gAds.computeVolts(raw) * kAcs758DividerRatio;
    }
  }
  gBoot.acsZero = bringup::acs758Zero(samples, n, inaCurrent);
  gAcsZeroV = gBoot.acsZero.zeroV;  // nominal unless the calibration was accepted
}

void read(Readings& out, uint32_t nowMs) {
  out = Readings();
  readIna(out, nowMs);
  readAds(out, nowMs);
  computeGroups(out);
  readMpu(out, nowMs);
  readTemps(out, nowMs);
}

const char* faultName(uint8_t bit) { return bit < FAULT_COUNT ? kFaultNames[bit] : nullptr; }

const BootInfo& bootInfo() { return gBoot; }

}  // namespace sensor_io

#include "alarms.h"

#include <Adafruit_NeoPixel.h>
#include <Arduino.h>

namespace alarms {
namespace {

using namespace bv_config;

const char* const kAlarmNames[ALARM_COUNT] = {
    "G1_OVER_VOLTAGE",          "G2_OVER_VOLTAGE",          "G3_OVER_VOLTAGE",
    "G4_OVER_VOLTAGE",          "G1_UNDER_VOLTAGE",         "G2_UNDER_VOLTAGE",
    "G3_UNDER_VOLTAGE",         "G4_UNDER_VOLTAGE",         "CELL_IMBALANCE",
    "DISCHARGE_OVER_CURRENT",   "CHARGE_OVER_CURRENT",      "TEMP-01_OVER_TEMPERATURE",
    "TEMP-02_OVER_TEMPERATURE", "TEMP-03_OVER_TEMPERATURE", "TEMP-04_OVER_TEMPERATURE",
};

constexpr uint32_t kBlinkHalfPeriodMs = 500;

Adafruit_NeoPixel gPixel(1, kWs2812Pin, NEO_GRB + NEO_KHZ800);
uint32_t gShownColor = 0xFFFFFFFFUL;  // forces the first show()

void setAlarm(Result& r, uint8_t bit, bool critical) {
  if (critical) {
    r.criticalMask |= (1UL << bit);
  } else {
    r.warningMask |= (1UL << bit);
  }
}

// Strict "above": value > crit -> CRITICAL, value > warn -> WARNING.
void checkAbove(bool valid, float value, float warn, float crit, uint8_t bit, Result& r) {
  if (!valid) return;
  if (value > crit) {
    setAlarm(r, bit, true);
  } else if (value > warn) {
    setAlarm(r, bit, false);
  }
}

// Strict "below": value < crit -> CRITICAL, value < warn -> WARNING.
void checkBelow(bool valid, float value, float warn, float crit, uint8_t bit, Result& r) {
  if (!valid) return;
  if (value < crit) {
    setAlarm(r, bit, true);
  } else if (value < warn) {
    setAlarm(r, bit, false);
  }
}

void setBuzzer(bool on) { digitalWrite(kBuzzerPin, (on == kBuzzerActiveHigh) ? HIGH : LOW); }

}  // namespace

void begin() {
  pinMode(kBuzzerPin, OUTPUT);
  setBuzzer(false);
  gPixel.begin();
  gPixel.clear();
  gPixel.show();
}

Result evaluate(const sensor_io::Readings& r) {
  Result out;

  // Per-group over/under voltage (G1..G4 from the local taps).
  float minV = 0.0f;
  float maxV = 0.0f;
  int validGroups = 0;
  for (int g = 0; g < kSeriesCount; ++g) {
    const OptionalFloat& v = r.groups[g];
    checkAbove(v.valid, v.value, kCellOverVoltageWarnV, kCellOverVoltageCritV,
               static_cast<uint8_t>(ALARM_G1_OVER_VOLTAGE + g), out);
    checkBelow(v.valid, v.value, kCellUnderVoltageWarnV, kCellUnderVoltageCritV,
               static_cast<uint8_t>(ALARM_G1_UNDER_VOLTAGE + g), out);
    if (!v.valid) continue;
    if (validGroups == 0 || v.value < minV) minV = v.value;
    if (validGroups == 0 || v.value > maxV) maxV = v.value;
    ++validGroups;
  }

  // Imbalance = max - min over the groups that are available (needs at least two).
  if (validGroups >= 2) {
    checkAbove(true, (maxV - minV) * 1000.0f, kCellImbalanceWarnMv, kCellImbalanceCritMv,
               ALARM_CELL_IMBALANCE, out);
  }

  // Current: INA226 only (primary source). The ACS758 is an uncalibrated cross-check and is not
  // allowed to cut the load. Positive = discharge, negative = charge (limits are magnitudes).
  if (r.packCurrent.valid) {
    const float i = r.packCurrent.value;
    checkAbove(true, i, kDischargeOverCurrentWarnA, kDischargeOverCurrentCritA,
               ALARM_DISCHARGE_OVER_CURRENT, out);
    checkAbove(true, -i, kChargeOverCurrentWarnA, kChargeOverCurrentCritA,
               ALARM_CHARGE_OVER_CURRENT, out);
  }

  // Temperatures: T3 (heatsink) has its own limits, T1/T2/T4 use the cell limits.
  for (int t = 0; t < kTempProbeCount; ++t) {
    const OptionalFloat& v = r.temps[t];
    const float warn = kTempIsHeatsink[t] ? kHeatsinkOverTempWarnC : kCellOverTempWarnC;
    const float crit = kTempIsHeatsink[t] ? kHeatsinkOverTempCritC : kCellOverTempCritC;
    checkAbove(v.valid, v.value, warn, crit, static_cast<uint8_t>(ALARM_TEMP1_OVER_TEMPERATURE + t),
               out);
  }

  if (out.criticalMask != 0) {
    out.level = Level::kCritical;
  } else if (out.warningMask != 0) {
    out.level = Level::kWarning;
  }
  return out;
}

bool criticalExceptUnderVoltage(const Result& r) {
  uint32_t underVoltage = 0;
  for (int g = 0; g < kSeriesCount; ++g) underVoltage |= (1UL << (ALARM_G1_UNDER_VOLTAGE + g));
  return (r.criticalMask & ~underVoltage) != 0;
}

void updateIndicators(Level level, bool noSensorData, uint32_t nowMs) {
  uint32_t color = 0;
  bool buzz = false;
  switch (level) {
    case Level::kCritical:
      color = Adafruit_NeoPixel::Color(80, 0, 0);  // red, solid
      buzz = true;
      break;
    case Level::kWarning: {
      const bool phaseOn = ((nowMs / kBlinkHalfPeriodMs) % 2) == 0;
      color = phaseOn ? Adafruit_NeoPixel::Color(60, 25, 0) : 0;  // amber, blinking
      break;
    }
    case Level::kNormal:
    default:
      color = noSensorData ? Adafruit_NeoPixel::Color(0, 0, 10)   // dim blue: nothing to judge
                           : Adafruit_NeoPixel::Color(0, 10, 0);  // dim green
      break;
  }

  if (color != gShownColor) {
    gPixel.setPixelColor(0, color);
    gPixel.show();
    gShownColor = color;
  }
  setBuzzer(buzz);
}

const char* alarmName(uint8_t bit) { return bit < ALARM_COUNT ? kAlarmNames[bit] : nullptr; }

}  // namespace alarms

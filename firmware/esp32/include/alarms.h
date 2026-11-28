#pragma once
/**
 * Local, informational alarms on the ESP32's own readings (thresholds from board_config.h,
 * strict comparisons). Missing data (null) never raises an alarm.
 *
 * The DALY BMS is the only protection authority. A CRITICAL local alarm other than under-voltage
 * additionally forces the load MOSFET OFF (lib/bv_core/load_safety), a safety measure, not
 * battery protection. Under-voltage is excluded because its 2.60 V critical level sits above the
 * 2.5 V cut-off: the explicit GROUP_CUTOFF / PACK_CUTOFF failsafes end a discharge instead.
 *
 * Indicators: WS2812B dim green = normal, amber blinking = warning, red solid + buzzer =
 * critical, dim blue = no sensor data at all (nothing to evaluate).
 */
#include <stdint.h>

#include "sensors.h"

namespace alarms {

enum class Level : uint8_t { kNormal = 0, kWarning = 1, kCritical = 2 };

enum AlarmBit : uint8_t {
  ALARM_G1_OVER_VOLTAGE = 0,
  ALARM_G2_OVER_VOLTAGE,
  ALARM_G3_OVER_VOLTAGE,
  ALARM_G4_OVER_VOLTAGE,
  ALARM_G1_UNDER_VOLTAGE,
  ALARM_G2_UNDER_VOLTAGE,
  ALARM_G3_UNDER_VOLTAGE,
  ALARM_G4_UNDER_VOLTAGE,
  ALARM_CELL_IMBALANCE,
  ALARM_DISCHARGE_OVER_CURRENT,
  ALARM_CHARGE_OVER_CURRENT,
  ALARM_TEMP1_OVER_TEMPERATURE,
  ALARM_TEMP2_OVER_TEMPERATURE,
  ALARM_TEMP3_OVER_TEMPERATURE,
  ALARM_TEMP4_OVER_TEMPERATURE,
  ALARM_COUNT
};
static_assert(ALARM_COUNT <= 32, "alarm masks are 32 bits");

struct Result {
  Level level = Level::kNormal;
  uint32_t warningMask = 0;   // bits of AlarmBit at WARNING level
  uint32_t criticalMask = 0;  // bits of AlarmBit at CRITICAL level (not also set in warningMask)
};

void begin();
Result evaluate(const sensor_io::Readings& r);
// Any CRITICAL alarm except group under-voltage (see above): these cut the load.
bool criticalExceptUnderVoltage(const Result& r);
// Drives the WS2812B and the buzzer. Call every loop (handles the amber blink).
void updateIndicators(Level level, bool noSensorData, uint32_t nowMs);
const char* alarmName(uint8_t bit);

}  // namespace alarms

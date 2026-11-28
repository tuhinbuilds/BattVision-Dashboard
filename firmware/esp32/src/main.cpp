/**
 * BattVision ESP32-S3 acquisition firmware (PRD v4.0, telemetry packet schema 1.1)
 * Target: PCBCupid Glyph ESP32-S3 -> Raspberry Pi 4 over USB-C serial (USB CDC), 1 Hz NDJSON.
 *
 * Modules:
 *   sensors.cpp   INA226, ADS1115 (B1..B3 taps, ACS758), MPU6050, 4 x DS18B20, G1..G4
 *   daly_bms.cpp  DALY Smart BMS UART driver (protocol in lib/bv_core/daly_protocol)
 *   alarms.cpp    local informational alarms + WS2812B / buzzer
 *   commands.cpp  Pi commands (HB, LOAD ON <id>, LOAD OFF, STATUS) and the load MOSFET
 *   packet.cpp    v1.1 JSON line serializer + status line
 *   lib/bv_core   hardware-free logic, host-tested: DALY protocol, load failsafes
 *                 (load_safety), sensor bring-up (bringup)
 *
 * Load failsafes (independent of the Pi, every loop): heartbeat lost, pack / DALY group below the
 * cut-off, T3 >= limit or missing, critical alarm except under-voltage. See load_safety.h.
 *
 * Cycle rule (honest source): a telemetry frame is sent with source "SERIAL_HARDWARE" only when
 * at least one sensor value passed validation this cycle, or the DALY sent a valid frame since
 * the previous cycle. Otherwise NOTHING is sent for that cycle (the backend only accepts
 * telemetry lines, and an all-null frame would wrongly look like live hardware data). Skipped
 * cycles are counted and reported in the next frame as "NO_DATA_CYCLES_SKIPPED:<n>"; the
 * sequence number only advances on frames actually sent. The Pi sees the gap as a stale stream.
 *
 * SAFETY: the DALY BMS is the only protection authority. All GPIO numbers are PROVISIONAL
 * (see include/board_config.h).
 */
#include <Arduino.h>
#include <driver/gpio.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>
#if __has_include(<esp_arduino_version.h>)
#include <esp_arduino_version.h>
#endif

#include "alarms.h"
#include "board_config.h"
#include "commands.h"
#include "daly_bms.h"
#include "packet.h"
#include "sensors.h"

// The load MOSFET gate is driven OFF before anything else runs: this constructor runs before the
// C++ static constructors (NeoPixel, OneWire, ...) and before setup(). Between reset and here the
// gate is held OFF only by the external 10 kOhm pull-down (board_config.h), which must be fitted.
static void __attribute__((constructor(101))) loadGateOffEarly() {
  const gpio_num_t pin = static_cast<gpio_num_t>(bv_config::kLoadMosfetPin);
  gpio_set_level(pin, bv_config::kLoadGateActiveHigh ? 0 : 1);
  gpio_set_direction(pin, GPIO_MODE_OUTPUT);
}

namespace {

using namespace bv_config;

uint32_t gSequence = 0;
uint32_t gLastStatusMs = 0;
uint32_t gLastHeatsinkValidMs = 0;
sensor_io::Readings gLastReadings;
uint32_t gLastCycleMs = 0;
uint32_t gSkippedSinceLastFrame = 0;
uint32_t gDroppedSinceLastFrame = 0;
uint32_t gLastBmsFrameCount = 0;
alarms::Result gAlarm;
bool gNoSensorData = true;
char gFrameBuffer[kFrameBufferSize];

// Task watchdog, 5 s, for the Arduino loop task. The API changed between Arduino-ESP32 2.x
// (ESP-IDF 4.4: init(timeout_s, panic)) and 3.x (ESP-IDF 5.x: config struct; the TWDT is already
// running, so it is reconfigured).
void watchdogBegin() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  esp_task_wdt_config_t config = {};
  config.timeout_ms = kWatchdogTimeoutMs;
  config.idle_core_mask = 0;  // watch only the subscribed loop task, not the idle tasks
  config.trigger_panic = true;
  if (esp_task_wdt_reconfigure(&config) != ESP_OK) {
    esp_task_wdt_init(&config);
  }
#else
  esp_task_wdt_init(kWatchdogTimeoutMs / 1000, /*panic=*/true);
#endif
  esp_task_wdt_add(nullptr);  // nullptr = the calling task (loopTask)
}

void runTelemetryCycle(uint32_t nowMs) {
  sensor_io::Readings readings;
  sensor_io::read(readings, nowMs);

  daly::Snapshot bms;
  daly::snapshot(bms, nowMs);
  const uint32_t bmsFrames = daly::validFrameCount();
  const bool bmsAnswered = bmsFrames != gLastBmsFrameCount;
  gLastBmsFrameCount = bmsFrames;

  gAlarm = alarms::evaluate(readings);
  gLastReadings = readings;
  if (readings.temps[2].valid) gLastHeatsinkValidMs = nowMs;  // T3 = load heatsink
  gNoSensorData = readings.successfulReads == 0 && !bmsAnswered;

  if (gNoSensorData) {
    ++gSkippedSinceLastFrame;  // nothing measured: do not claim hardware data
    return;
  }

  packet::Inputs in;
  in.sequence = gSequence + 1;
  in.uptimeMs = static_cast<uint64_t>(esp_timer_get_time() / 1000);
  in.sensors = &readings;
  in.bms = &bms;
  in.alarm = &gAlarm;
  in.loadOn = control::loadOn();
  in.heartbeatLost = control::heartbeatLost(nowMs);
  in.skippedCycles = gSkippedSinceLastFrame;
  in.droppedFrames = gDroppedSinceLastFrame;

  const size_t len = packet::serialize(in, gFrameBuffer, sizeof(gFrameBuffer));
  if (len == 0) {
    ++gDroppedSinceLastFrame;  // never send a truncated line
    return;
  }
  Serial.write(reinterpret_cast<const uint8_t*>(gFrameBuffer), len);
  Serial.write('\n');
  gSequence = in.sequence;
  gSkippedSinceLastFrame = 0;
  gDroppedSinceLastFrame = 0;
}

void sendStatus(const char* event, uint32_t nowMs) {
  gLastStatusMs = nowMs;
  const size_t len = packet::serializeStatus(event, static_cast<uint64_t>(esp_timer_get_time() / 1000),
                                             gFrameBuffer, sizeof(gFrameBuffer));
  if (len == 0) return;  // never a truncated line
  Serial.write(reinterpret_cast<const uint8_t*>(gFrameBuffer), len);
  Serial.write('\n');
}

// Failsafe inputs from the latest 1 Hz readings and the live DALY snapshot (fresh fields only).
safety::Inputs failsafeInputs(uint32_t nowMs) {
  safety::Inputs in;
  in.inaPackVoltage = gLastReadings.packVoltage;
  daly::Snapshot bms;
  daly::snapshot(bms, nowMs);
  in.dalyPackVoltage = bms.packVoltage;
  for (int g = 0; g < kSeriesCount; ++g) in.dalyGroups[g] = bms.cellVoltages[g];
  in.heatsinkC = gLastReadings.temps[2];
  if (control::loadOn() && !in.heatsinkC.valid) {
    const uint32_t since = control::loadOnSinceMs();
    const uint32_t ref = (int32_t)(gLastHeatsinkValidMs - since) > 0 ? gLastHeatsinkValidMs : since;
    in.heatsinkMissingMs = nowMs - ref;
  }
  in.criticalAlarmExceptUnderVoltage = alarms::criticalExceptUnderVoltage(gAlarm);
  return in;
}

}  // namespace

void setup() {
  control::begin();  // load MOSFET OFF first (the early constructor already drove it low)
  alarms::begin();
  Serial.begin(kPiSerialBaud);
  watchdogBegin();
  sensor_io::begin();  // I2C scan, INA226 calibration, DS18B20 roles
  esp_task_wdt_reset();
  sensor_io::calibrateAcs758Zero(millis());  // load is OFF here
  esp_task_wdt_reset();
  daly::begin();
  sendStatus("BOOT", millis());
  gLastCycleMs = millis();
}

void loop() {
  esp_task_wdt_reset();
  const uint32_t now = millis();

  const safety::Inputs failsafe = failsafeInputs(now);
  control::pollSerial(now, failsafe);
  daly::poll(now);
  if (control::takeStatusRequest()) {
    sendStatus("REQUEST", now);
  } else if ((uint32_t)(now - gLastStatusMs) >= kStatusIntervalMs) {
    sendStatus("PERIODIC", now);
  }

  // Wrap-safe 1 Hz scheduler (unsigned subtraction survives the millis() rollover).
  if ((uint32_t)(now - gLastCycleMs) >= kTelemetryIntervalMs) {
    gLastCycleMs = now;
    runTelemetryCycle(now);
  }

  const uint32_t later = millis();
  control::enforceSafety(later, failsafeInputs(later));
  alarms::updateIndicators(gAlarm.level, gNoSensorData, millis());
  delay(1);  // yield
}

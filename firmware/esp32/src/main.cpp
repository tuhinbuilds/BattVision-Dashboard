/**
 * BattVision ESP32-S3 acquisition firmware (PRD v4.0, telemetry packet schema 1.1)
 * Target: PCBCupid Glyph ESP32-S3 -> Raspberry Pi 4 over USB-C serial (USB CDC), 1 Hz NDJSON.
 *
 * Modules:
 *   sensors.cpp   INA226, ADS1115 (B1..B3 taps, ACS758), MPU6050, 4 x DS18B20, G1..G4
 *   daly_bms.cpp  DALY Smart BMS UART client (STUB, see TODOs)
 *   alarms.cpp    local informational alarms + WS2812B / buzzer
 *   commands.cpp  Pi commands (HB, LOAD ON <id>, LOAD OFF) and load MOSFET control
 *   packet.cpp    v1.1 JSON line serializer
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

namespace {

using namespace bv_config;

uint32_t gSequence = 0;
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

}  // namespace

void setup() {
  control::begin();  // load MOSFET OFF before anything else
  alarms::begin();
  Serial.begin(kPiSerialBaud);
  watchdogBegin();
  sensor_io::begin();
  esp_task_wdt_reset();
  daly::begin();
  gLastCycleMs = millis();
}

void loop() {
  esp_task_wdt_reset();
  const uint32_t now = millis();

  control::pollSerial(now, gAlarm.level == alarms::Level::kCritical);
  daly::poll(now);

  // Wrap-safe 1 Hz scheduler (unsigned subtraction survives the millis() rollover).
  if ((uint32_t)(now - gLastCycleMs) >= kTelemetryIntervalMs) {
    gLastCycleMs = now;
    runTelemetryCycle(now);
  }

  control::enforceSafety(millis(), gAlarm.level == alarms::Level::kCritical);
  alarms::updateIndicators(gAlarm.level, gNoSensorData, millis());
  delay(1);  // yield
}

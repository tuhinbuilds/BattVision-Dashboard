#pragma once
/**
 * BattVision ESP32-S3 board and hardware configuration (PRD v4.0, Part D).
 *
 * Controller: PCBCupid Glyph ESP32-S3
 * Pack:       BV-PACK-4S3P, 4S3P LiFePO4, 12 x HX IFR32700 (3.2 V, 6 Ah)
 *             12.8 V nominal, 14.6 V full, 10.0 V cut-off, 18 Ah
 *
 * SINGLE SOURCE OF TRUTH: shared/hardware.json.
 * Every pin, address, ratio, threshold and timeout below MUST stay equal to the value in
 * shared/hardware.json. If you change one, change the other in the same commit.
 *
 * SAFETY: the DALY Smart BMS 4S is the ONLY protection authority for this pack.
 * Firmware alarms are informational. The firmware load cut (GPIO7) is an additional safety
 * measure, NOT battery protection. Never rely on this firmware to protect the cells.
 */
#include <stdint.h>

namespace bv_config {

// ---------------------------------------------------------------------------------------------
// Identity / packet
// ---------------------------------------------------------------------------------------------
constexpr const char* kDeviceId = "BV-ESP32-01";
constexpr const char* kFirmwareVersion = "1.2.0";
constexpr const char* kSchemaVersion = "1.1";
constexpr const char* kSourceHardware = "SERIAL_HARDWARE";

// ---------------------------------------------------------------------------------------------
// Pack (shared/hardware.json "pack")
// ---------------------------------------------------------------------------------------------
constexpr int kSeriesCount = 4;
constexpr int kParallelCount = 3;
constexpr float kPackNominalVoltageV = 12.8f;
constexpr float kPackFullVoltageV = 14.6f;
constexpr float kPackCutoffVoltageV = 10.0f;
constexpr float kPackCapacityAh = kParallelCount * 6.0f;
constexpr float kCellCutoffVoltageV = 2.5f;  // pack.cell.cutoff_voltage_v

// =============================================================================================
// !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
// !!  ALL GPIO NUMBERS BELOW ARE PROVISIONAL (shared/hardware.json "gpio_provisional": true). !!
// !!  They have NOT been checked against the PCBCupid Glyph ESP32-S3 schematic/silkscreen.     !!
// !!  Before wiring anything to the pack:                                                     !!
// !!   - confirm every pin is broken out on the Glyph header and is not a strapping pin       !!
// !!     (GPIO0/3/45/46), a USB pin (GPIO19/20), or wired to on-board flash/PSRAM/LED;        !!
// !!   - confirm whether the Glyph already has an on-board WS2812 on another GPIO;            !!
// !!   - fit a 10 kOhm pull-down on the GPIO7 MOSFET gate so the load stays OFF while the     !!
// !!     ESP32 is in reset/boot (before setup() drives the pin LOW).                          !!
// !!  Update shared/hardware.json and this file together once verified.                       !!
// !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
// =============================================================================================
constexpr int kI2cSdaPin = 4;          // PROVISIONAL
constexpr int kI2cSclPin = 5;          // PROVISIONAL
constexpr int kOneWirePin = 6;         // PROVISIONAL, external 4.7 kOhm pull-up to 3.3 V
constexpr int kLoadMosfetPin = 7;      // PROVISIONAL, gate of 2 x IRLZ44N (load bank)
constexpr int kBuzzerPin = 8;          // PROVISIONAL
constexpr int kWs2812Pin = 9;          // PROVISIONAL
constexpr int kDalyUartTxPin = 15;     // PROVISIONAL, ESP32 TX -> DALY RX
constexpr int kDalyUartRxPin = 16;     // PROVISIONAL, ESP32 RX <- DALY TX
constexpr int kPiUartTxPin = 17;       // PROVISIONAL, alternative Pi link only (unused: USB CDC)
constexpr int kPiUartRxPin = 18;       // PROVISIONAL, alternative Pi link only (unused: USB CDC)

// ---------------------------------------------------------------------------------------------
// I2C bus (INA226, ADS1115, MPU6050). TODO(hardware): confirm addresses with an I2C scan.
// ---------------------------------------------------------------------------------------------
constexpr uint8_t kIna226Address = 0x40;
constexpr uint8_t kAds1115Address = 0x48;
constexpr uint8_t kMpu6050Address = 0x68;
constexpr uint32_t kI2cClockHz = 100000;
constexpr uint16_t kI2cTimeoutMs = 50;

// ---------------------------------------------------------------------------------------------
// INA226: pack voltage (VBUS, no divider, max 36 V) and PRIMARY pack current.
//
// WARNING (shunt sizing): the INA226 shunt input full scale is 81.92 mV.
//   - an R100 (0.1 Ohm) shunt saturates at ~0.8 A  -> useless for this pack (load ~5.1 A);
//   - an R010 (0.01 Ohm) shunt covers ~8.2 A        -> too tight for the 10 A critical limit;
//   - an R002 (0.002 Ohm) shunt covers ~41 A        -> chosen default.
// TODO(hardware): confirm the shunt actually fitted on the module (many breakout boards ship
// with R100) and measure its real resistance; update this constant and shared/hardware.json.
// ---------------------------------------------------------------------------------------------
// ONE place for the shunt: lib/bv_core/ina226_calibration computes the range, the current LSB and
// the calibration register from it (firmware.ina226 in shared/hardware.json).
constexpr float kIna226ShuntOhms = 0.002f;           // HARDWARE: confirm fitted shunt (unverified)
constexpr float kIna226ShuntFullScaleV = 0.08192f;   // INA226 datasheet
constexpr float kIna226MaxExpectedCurrentA = 20.0f;  // calibration range; capped by shunt FS
// Boot warns when the shunt cannot measure this much (the 8 A discharge warning threshold).
constexpr float kIna226MinRequiredRangeA = 8.0f;
// Sign convention: positive = discharge. TODO(hardware): confirm shunt orientation (IN+ must be
// on the side current flows FROM during discharge); flip to -1.0f if charge reads positive.
constexpr float kIna226CurrentSign = 1.0f;

// ---------------------------------------------------------------------------------------------
// ADS1115 (16-bit ADC). Channels and divider ratios (V_real = V_adc * ratio):
//   A0 = B1 tap (divide by 2), A1 = B2 tap (by 3), A2 = B3 tap (by 4), A3 = ACS758 output (x2/3).
// TODO(calibration): replace the nominal ratios with ratios measured against a multimeter.
// TODO(hardware): confirm the ADS1115 VDD; no input may exceed VDD + 0.3 V.
// ---------------------------------------------------------------------------------------------
constexpr int kAdsTapCount = 3;  // B1, B2, B3
constexpr float kAdsTapDividerRatio[kAdsTapCount] = {2.0f, 3.0f, 4.0f};
constexpr float kAcs758DividerRatio = 1.5f;  // ADC input = sensor output x 2/3

// ---------------------------------------------------------------------------------------------
// ACS758-50B (bidirectional Hall sensor, +/-50 A): current cross-check only (INA226 is primary).
// Ratiometric: 40 mV/A and Vcc/2 zero offset at a 5.0 V supply (26.4 mV/A, 1.65 V at 3.3 V).
// TODO(calibration): measure the zero-current output (V at sensor pin, before the divider) and
// the sensitivity on the bench; confirm the supply voltage and the current direction (sign).
// ---------------------------------------------------------------------------------------------
constexpr float kAcs758NominalRangeA = 50.0f;
constexpr float kAcs758SupplyV = 5.0f;              // TODO(hardware): confirm
constexpr float kAcs758ZeroOffsetV = 2.5f;          // TODO(calibration): measure at 0 A
constexpr float kAcs758SensitivityVPerA = 0.040f;   // TODO(calibration): measure
constexpr float kAcs758CurrentSign = 1.0f;          // TODO(hardware): +1 if discharge reads +
// Zero-current calibration at boot (load OFF). Accepted only when the INA226 sees less than
// kAcs758ZeroCalMaxInaCurrentA, the mean is within kAcs758ZeroToleranceV of the nominal zero and
// the samples spread less than kAcs758ZeroMaxSpreadV; otherwise the nominal zero is kept.
constexpr int kAcs758ZeroCalSamples = 32;
constexpr float kAcs758ZeroCalMaxInaCurrentA = 0.5f;
constexpr float kAcs758ZeroToleranceV = 0.25f;
constexpr float kAcs758ZeroMaxSpreadV = 0.05f;

// ---------------------------------------------------------------------------------------------
// DS18B20 probes on the 1-Wire bus. Packet keys TEMP-01..TEMP-04:
//   T1 = TEMP-01 cell (S1 side), T2 = TEMP-02 cell (S4 side),
//   T3 = TEMP-03 load-bank heatsink, T4 = TEMP-04 ambient.
// TODO(hardware): probe ROM codes are unknown, so roles are assigned in 1-Wire discovery
// (search) order, which follows the ROM codes, NOT the physical position. Read each probe's
// 64-bit ROM once (warm one probe at a time) and pin it below; an all-zero entry means
// "assign by discovery order".
// ---------------------------------------------------------------------------------------------
constexpr int kTempProbeCount = 4;
constexpr const char* const kTempPacketKeys[kTempProbeCount] = {"TEMP-01", "TEMP-02", "TEMP-03",
                                                                 "TEMP-04"};
constexpr bool kTempIsHeatsink[kTempProbeCount] = {false, false, true, false};
// Mirrors firmware.ds18b20_roms (null there = all-zero here). The boot status line prints every
// ROM found on the bus, so copy them from there.
constexpr uint8_t kTempProbeRom[kTempProbeCount][8] = {
    {0, 0, 0, 0, 0, 0, 0, 0},  // T1 HARDWARE: pin ROM code
    {0, 0, 0, 0, 0, 0, 0, 0},  // T2 HARDWARE: pin ROM code
    {0, 0, 0, 0, 0, 0, 0, 0},  // T3 HARDWARE: pin ROM code
    {0, 0, 0, 0, 0, 0, 0, 0},  // T4 HARDWARE: pin ROM code
};
// Bring-up only: fill unpinned roles in 1-Wire discovery order. Set false once all four ROMs are
// pinned, so a swapped or replaced probe shows as missing instead of taking another role.
constexpr bool kTempAllowDiscoveryOrder = true;
constexpr uint8_t kDs18b20ResolutionBits = 12;
constexpr uint32_t kDs18b20ConversionMs = 750;   // 12-bit conversion time
constexpr uint32_t kTempRediscoveryMs = 30000;   // only while no probe at all is assigned

// ---------------------------------------------------------------------------------------------
// DALY Smart BMS 4S (UART, Serial1), firmware.daly_uart. HARDWARE: confirm the baud (9600 is
// the documented default) and the UART logic level of the DALY port (level shifter if not 3.3 V).
// Field layouts and scaling: lib/bv_core/daly_protocol.cpp, table kFieldSpecs (unverified).
// ---------------------------------------------------------------------------------------------
constexpr uint32_t kDalyBaud = 9600;             // HARDWARE (unverified)
constexpr uint8_t kDalyHostAddress = 0x40;       // request address (UART/RS485)
constexpr uint8_t kDalyReplyAddress = 0x01;      // reply address
constexpr int kBmsNtcCount = 2;                  // HARDWARE: NTCs the 4S unit reports (0x94)
constexpr uint32_t kDalyRequestGapMs = 100;      // idle time between a reply and the next request
constexpr uint32_t kDalyReplyTimeoutMs = 250;    // give up on a request after this (13 B = ~14 ms)
constexpr uint32_t kDalyInterByteTimeoutMs = 20; // a gap inside a frame drops the partial frame
constexpr uint32_t kBmsStaleMs = 5000;           // timeouts.bms_link_lost_seconds

// ---------------------------------------------------------------------------------------------
// Raspberry Pi link: USB-C serial (USB CDC), newline-delimited JSON. Baud is ignored by USB CDC
// but kept for the alternative UART link.
// ---------------------------------------------------------------------------------------------
constexpr uint32_t kPiSerialBaud = 115200;
constexpr uint32_t kPiHeartbeatTimeoutMs = 10000;  // firmware.load_failsafe.pi_link_lost_s
constexpr int kCommandLineMax = 64;
constexpr int kLoadIdMaxLen = 32;

// ---------------------------------------------------------------------------------------------
// Load bank and charger (informational)
// ---------------------------------------------------------------------------------------------
constexpr float kLoadBankOhms = 2.5f;     // ~5.1 A at 12.8 V
constexpr float kChargerVoltageV = 14.6f; // CC-CV
constexpr float kChargerCurrentA = 5.0f;
constexpr bool kLoadGateActiveHigh = true;  // IRLZ44N low-side switch: HIGH = load ON
constexpr bool kBuzzerActiveHigh = true;    // TODO(hardware): active (DC) buzzer assumed

// ---------------------------------------------------------------------------------------------
// Load failsafes (firmware.load_failsafe), enforced by the firmware alone, every loop:
//   Pi heartbeat lost > kPiHeartbeatTimeoutMs, pack < kLoadCutPackVoltageV (INA226, else DALY),
//   any DALY group < kLoadCutGroupVoltageV, T3 >= kLoadCutHeatsinkC, T3 missing for
//   kLoadCutHeatsinkMissingMs while the load is on. See lib/bv_core/load_safety.
// ---------------------------------------------------------------------------------------------
constexpr float kLoadCutPackVoltageV = kSeriesCount * kCellCutoffVoltageV;  // 10.0 V
constexpr float kLoadCutGroupVoltageV = kCellCutoffVoltageV;                // 2.5 V
constexpr float kLoadCutHeatsinkC = 85.0f;               // = heatsink critical (inclusive)
constexpr uint32_t kLoadCutHeatsinkMissingMs = 5000;
constexpr bool kLoadCutOnHeatsinkProbeMissing = true;

// ---------------------------------------------------------------------------------------------
// Local alarm thresholds (shared/hardware.json "thresholds"). All comparisons are STRICT.
// Current sign: positive = discharge, negative = charge (charge limits are magnitudes).
// ---------------------------------------------------------------------------------------------
constexpr float kCellOverVoltageWarnV = 3.65f;
constexpr float kCellOverVoltageCritV = 3.70f;
constexpr float kCellUnderVoltageWarnV = 2.80f;
constexpr float kCellUnderVoltageCritV = 2.60f;
constexpr float kCellImbalanceWarnMv = 50.0f;
constexpr float kCellImbalanceCritMv = 100.0f;
constexpr float kDischargeOverCurrentWarnA = 8.0f;
constexpr float kDischargeOverCurrentCritA = 10.0f;
constexpr float kChargeOverCurrentWarnA = 6.0f;
constexpr float kChargeOverCurrentCritA = 7.0f;
constexpr float kCellOverTempWarnC = 45.0f;      // T1, T2, T4
constexpr float kCellOverTempCritC = 55.0f;
constexpr float kHeatsinkOverTempWarnC = 70.0f;  // T3 only
constexpr float kHeatsinkOverTempCritC = 85.0f;

// ---------------------------------------------------------------------------------------------
// Validation bounds (shared/hardware.json "validation_bounds"); out of range -> JSON null.
// ---------------------------------------------------------------------------------------------
constexpr float kPackVoltageMinV = 0.0f;
constexpr float kPackVoltageMaxV = 20.0f;
constexpr float kPackCurrentMinA = -55.0f;
constexpr float kPackCurrentMaxA = 55.0f;
constexpr float kCellVoltageMinV = 0.0f;
constexpr float kCellVoltageMaxV = 5.0f;
constexpr float kTempMinC = -40.0f;
constexpr float kTempMaxC = 150.0f;
constexpr float kAccelMaxG = 16.0f;
constexpr float kGyroMaxDps = 500.0f;

// ---------------------------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------------------------
constexpr uint32_t kTelemetryIntervalMs = 1000;    // 1 Hz
constexpr uint32_t kSensorStuckMs = 60000;         // timeouts.sensor_stuck_seconds
constexpr uint32_t kSensorRetryIntervalMs = 5000;  // re-init a failed I2C device
constexpr uint32_t kAdsConversionTimeoutMs = 25;   // 128 SPS -> ~8 ms per conversion
constexpr uint32_t kWatchdogTimeoutMs = 5000;
// Stuck detection is applied only where a frozen raw value is implausible (see sensors.cpp).
constexpr bool kStuckCheckAdsEnabled = true;
constexpr bool kStuckCheckMpuEnabled = true;

constexpr uint32_t kStatusIntervalMs = 60000;      // firmware.status_interval_s

constexpr int kFrameBufferSize = 2048;

}  // namespace bv_config

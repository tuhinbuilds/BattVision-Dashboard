#include "daly_bms.h"

#include <Arduino.h>
#include <HardwareSerial.h>
#include <string.h>

namespace daly {
namespace {

using namespace bv_config;

/*
 * DALY UART frame (13 bytes), as commonly published. TODO(hardware): confirm on the real BMS.
 *   [0] 0xA5 start
 *   [1] address: 0x40 host -> BMS, 0x01 BMS -> host (reply)
 *   [2] data id (command)
 *   [3] data length, always 8
 *   [4..11] 8 data bytes (all zero in a request)
 *   [12] checksum = low byte of the sum of bytes [0..11]
 */
constexpr uint8_t kStartByte = 0xA5;
constexpr uint8_t kHostAddress = 0x40;
constexpr uint8_t kReplyAddress = 0x01;
constexpr uint8_t kDataLength = 8;
constexpr size_t kFrameLength = 13;

// TODO(hardware): confirm every data id and byte layout below against the real DALY.
constexpr uint8_t kCmdSocVoltage = 0x90;    // [0..1] total V x0.1, [2..3] gather V, [4..5] current
                                            // (30000 offset, x0.1 A), [6..7] SoC x0.1 %
constexpr uint8_t kCmdMosfet = 0x93;        // [0] state, [1] charge MOS, [2] discharge MOS,
                                            // [3] BMS life, [4..7] remaining capacity mAh
constexpr uint8_t kCmdStatus = 0x94;        // [0] cell count, [1] NTC count, [2] charger,
                                            // [3] load, [4] DIO, [5..6] cycle count
constexpr uint8_t kCmdCellVoltages = 0x95;  // multi-frame: [0] frame no. (1-based),
                                            // [1..6] 3 cells in mV (big-endian), [7] reserved
constexpr uint8_t kCmdTemperatures = 0x96;  // [0] frame no., [1..7] temps, degC + 40 offset
constexpr uint8_t kCmdFailure = 0x98;       // [0..6] failure bitfields, [7] fault code

// The cycle count is not in 0x93 in the published protocol; it is read from 0x94.
const uint8_t kPollSequence[] = {kCmdSocVoltage,   kCmdMosfet,       kCmdStatus,
                                 kCmdCellVoltages, kCmdTemperatures, kCmdFailure};
constexpr size_t kPollCount = sizeof(kPollSequence) / sizeof(kPollSequence[0]);

// Names for the 0x98 failure bits (published protocol). nullptr = reserved.
const char* const kFailureNames[kFailureByteCount][8] = {
    {"CELL_OV_L1", "CELL_OV_L2", "CELL_UV_L1", "CELL_UV_L2", "PACK_OV_L1", "PACK_OV_L2",
     "PACK_UV_L1", "PACK_UV_L2"},
    {"CHG_OT_L1", "CHG_OT_L2", "CHG_UT_L1", "CHG_UT_L2", "DSG_OT_L1", "DSG_OT_L2", "DSG_UT_L1",
     "DSG_UT_L2"},
    {"CHG_OC_L1", "CHG_OC_L2", "DSG_OC_L1", "DSG_OC_L2", "SOC_HIGH_L1", "SOC_HIGH_L2",
     "SOC_LOW_L1", "SOC_LOW_L2"},
    {"CELL_DIFF_L1", "CELL_DIFF_L2", "TEMP_DIFF_L1", "TEMP_DIFF_L2", nullptr, nullptr, nullptr,
     nullptr},
    {"CHG_MOS_OT", "DSG_MOS_OT", "CHG_MOS_TEMP_SENSOR", "DSG_MOS_TEMP_SENSOR", "CHG_MOS_ADHESION",
     "DSG_MOS_ADHESION", "CHG_MOS_OPEN", "DSG_MOS_OPEN"},
    {"AFE_CHIP", "CELL_VOLTAGE_COLLECT", "CELL_TEMP_SENSOR", "EEPROM", "RTC", "PRECHARGE",
     "COMMUNICATION", "INTERNAL_COMMUNICATION"},
    {"CURRENT_MODULE", "PACK_VOLTAGE_DETECT", "SHORT_CIRCUIT", "LOW_VOLTAGE_NO_CHARGE", nullptr,
     nullptr, nullptr, nullptr},
};

struct Stamp {
  bool has = false;
  uint32_t ms = 0;
};

HardwareSerial& gUart = Serial1;

uint8_t gRx[kFrameLength];
size_t gRxLen = 0;

size_t gPollIndex = 0;
bool gRequestSent = false;
uint32_t gLastRequestMs = 0;

uint32_t gValidFrames = 0;
uint32_t gChecksumErrors = 0;
Stamp gLastValid;

float gSoc = 0.0f;
Stamp gSocStamp;
bool gChargeMos = false;
bool gDischargeMos = false;
Stamp gMosStamp;
int32_t gCycles = 0;
Stamp gCyclesStamp;
float gCells[kSeriesCount];
float gCellScratch[kSeriesCount];
uint8_t gCellMask = 0;
Stamp gCellsStamp;
float gNtc[kBmsNtcCount];
bool gNtcValid[kBmsNtcCount];
Stamp gNtcStamp;
uint8_t gFailure[kFailureByteCount];
Stamp gFailureStamp;

constexpr uint8_t kAllCellsMask = (1u << kSeriesCount) - 1u;

uint8_t checksum(const uint8_t* bytes, size_t n) {
  uint16_t sum = 0;
  for (size_t i = 0; i < n; ++i) sum += bytes[i];
  return static_cast<uint8_t>(sum & 0xFF);
}

uint16_t be16(const uint8_t* p) { return static_cast<uint16_t>((p[0] << 8) | p[1]); }

void mark(Stamp& s, uint32_t nowMs) {
  s.has = true;
  s.ms = nowMs;
}

bool fresh(const Stamp& s, uint32_t nowMs) {
  return s.has && (uint32_t)(nowMs - s.ms) < kBmsStaleMs;
}

void sendRequest(uint8_t dataId) {
  uint8_t frame[kFrameLength] = {kStartByte, kHostAddress, dataId, kDataLength, 0, 0, 0,
                                 0,          0,            0,      0,           0, 0};
  frame[kFrameLength - 1] = checksum(frame, kFrameLength - 1);
  if (dataId == kCmdCellVoltages) gCellMask = 0;  // start a new multi-frame collection
  gUart.write(frame, kFrameLength);
}

void handleFrame(const uint8_t* frame, uint32_t nowMs) {
  const uint8_t dataId = frame[2];
  const uint8_t* d = frame + 4;

  switch (dataId) {
    case kCmdSocVoltage: {
      const float soc = be16(d + 6) * 0.1f;
      if (soc >= 0.0f && soc <= 100.0f) {
        gSoc = soc;
        mark(gSocStamp, nowMs);
      }
      break;
    }
    case kCmdMosfet:
      gChargeMos = d[1] != 0;
      gDischargeMos = d[2] != 0;
      mark(gMosStamp, nowMs);
      break;
    case kCmdStatus:
      gCycles = be16(d + 5);
      mark(gCyclesStamp, nowMs);
      break;
    case kCmdCellVoltages: {
      const uint8_t frameNo = d[0];
      if (frameNo < 1) break;
      for (int j = 0; j < 3; ++j) {
        const int cell = (frameNo - 1) * 3 + j;
        if (cell >= kSeriesCount) break;
        const float v = be16(d + 1 + 2 * j) / 1000.0f;
        if (v >= kCellVoltageMinV && v <= kCellVoltageMaxV) {
          gCellScratch[cell] = v;
          gCellMask |= static_cast<uint8_t>(1u << cell);
        }
      }
      if (gCellMask == kAllCellsMask) {  // all cells of this round received
        memcpy(gCells, gCellScratch, sizeof(gCells));
        mark(gCellsStamp, nowMs);
        gCellMask = 0;
      }
      break;
    }
    case kCmdTemperatures:
      // TODO(hardware): confirm how many NTCs the 4S unit reports; an unused slot may read 0
      // (= -40 degC) and should then be ignored here.
      if (d[0] == 1) {
        for (int k = 0; k < kBmsNtcCount; ++k) {
          const float t = static_cast<float>(d[1 + k]) - 40.0f;
          gNtc[k] = t;
          gNtcValid[k] = (t >= kTempMinC && t <= kTempMaxC);
        }
        mark(gNtcStamp, nowMs);
      }
      break;
    case kCmdFailure:
      memcpy(gFailure, d, kFailureByteCount);
      mark(gFailureStamp, nowMs);
      break;
    default:
      break;  // valid checksum, unknown id: counts as link alive, data ignored
  }

  ++gValidFrames;
  mark(gLastValid, nowMs);
}

// Byte-wise frame assembler; resynchronises on 0xA5 after any framing error.
void feedByte(uint8_t b, uint32_t nowMs) {
  if (gRxLen == 0 && b != kStartByte) return;
  gRx[gRxLen++] = b;

  const bool badAddress = (gRxLen == 2 && b != kReplyAddress);
  const bool badLength = (gRxLen == 4 && b != kDataLength);
  if (badAddress || badLength) {
    gRxLen = 0;
    if (b == kStartByte) gRx[gRxLen++] = b;
    return;
  }

  if (gRxLen == kFrameLength) {
    if (checksum(gRx, kFrameLength - 1) == gRx[kFrameLength - 1]) {
      handleFrame(gRx, nowMs);
    } else {
      ++gChecksumErrors;
    }
    gRxLen = 0;
  }
}

}  // namespace

void begin() {
  // HardwareSerial::begin(baud, config, rxPin, txPin)
  gUart.begin(kDalyBaud, SERIAL_8N1, kDalyUartRxPin, kDalyUartTxPin);
  // TODO(hardware): some DALY units sleep after inactivity and need a wake-up (e.g. the
  // button or a charger) before answering on UART; confirm on the real BMS.
}

void poll(uint32_t nowMs) {
  int budget = 64;  // bound the time spent per loop
  while (budget-- > 0 && gUart.available() > 0) {
    feedByte(static_cast<uint8_t>(gUart.read()), nowMs);
  }

  if (!gRequestSent || (uint32_t)(nowMs - gLastRequestMs) >= kDalyRequestSlotMs) {
    gRequestSent = true;
    gLastRequestMs = nowMs;
    sendRequest(kPollSequence[gPollIndex]);
    gPollIndex = (gPollIndex + 1) % kPollCount;
  }
}

void snapshot(Snapshot& out, uint32_t nowMs) {
  out = Snapshot();
  out.linkOk = fresh(gLastValid, nowMs);
  if (!out.linkOk) return;  // everything null

  if (fresh(gCellsStamp, nowMs)) {
    for (int c = 0; c < kSeriesCount; ++c) out.cellVoltages[c].set(gCells[c]);
  }
  if (fresh(gSocStamp, nowMs)) out.soc.set(gSoc);
  if (fresh(gMosStamp, nowMs)) {
    out.chargeMos.set(gChargeMos);
    out.dischargeMos.set(gDischargeMos);
  }
  if (fresh(gCyclesStamp, nowMs)) out.cycles.set(gCycles);
  if (fresh(gNtcStamp, nowMs)) {
    for (int k = 0; k < kBmsNtcCount; ++k) {
      if (gNtcValid[k]) out.ntc[k].set(gNtc[k]);
    }
  }
  if (fresh(gFailureStamp, nowMs)) {
    out.failureValid = true;
    memcpy(out.failure, gFailure, kFailureByteCount);
  }
}

uint32_t validFrameCount() { return gValidFrames; }

const char* failureBitName(uint8_t byteIndex, uint8_t bit) {
  if (byteIndex >= kFailureByteCount || bit >= 8) return nullptr;
  return kFailureNames[byteIndex][bit];
}

}  // namespace daly

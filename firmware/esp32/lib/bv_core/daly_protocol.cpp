#include "daly_protocol.h"

#include <string.h>

namespace daly {

using namespace bv_config;

namespace {
// Who says so. Neither source is the official DALY document; both are open-source drivers that
// talk to real DALY units. "both" = python-daly-bms (dreadnought) and ESPHome daly_bms agree.
constexpr const char* kBoth = "python-daly-bms + ESPHome agree";
constexpr const char* kPython = "python-daly-bms only";
}  // namespace

/*
 * THE scaling table. value = (raw - rawOffset) * scale, raw = unsigned big-endian of `width`
 * bytes at data[offset + stride * slot]. All entries are UNVERIFIED against the official DALY
 * "RS485+UART Protocol" document; confirm them on the bench (docs/integration/BENCH_BRINGUP.md).
 *
 * Also unverified, and kept next to this table:
 *  - 0x90 current sign: python-daly-bms says (raw - 30000) > 0 is discharging, which is this
 *    project's convention (+ = discharge). ESPHome states no sign.
 *  - 0x96: a raw 0 (-40 degC) is taken as "no sensor in this slot" (assumption).
 *  - 0x97 balancing: cell N (1-based) = bit N-1 of the 8 data bytes read as one big-endian
 *    64-bit number (python-daly-bms; its own code marks this "todo: verify"). kBalanceBit().
 *  - 0x98 bytes 0..6: bit names in kFailureNames (published tables, translation quality noted
 *    by python-daly-bms); byte 7 "fault code": meaning not found in either source, forwarded raw.
 *  - 0x93 byte 3 ("BMS life" / cycles): python-daly-bms calls it unstable; not used.
 */
const FieldSpec kFieldSpecs[static_cast<int>(Field::kCount)] = {
    // field                    cmd   off w  str rawOffset  scale   verified source
    {Field::kTotalVoltage,      0x90, 0, 2, 0, 0.0f,     0.1f,   false, kBoth},
    {Field::kCurrent,           0x90, 4, 2, 0, 30000.0f, 0.1f,   false, kBoth},
    {Field::kSoc,               0x90, 6, 2, 0, 0.0f,     0.1f,   false, kBoth},
    {Field::kMaxCellVoltage,    0x91, 0, 2, 0, 0.0f,     0.001f, false, kBoth},
    {Field::kMaxCellIndex,      0x91, 2, 1, 0, 0.0f,     1.0f,   false, kBoth},
    {Field::kMinCellVoltage,    0x91, 3, 2, 0, 0.0f,     0.001f, false, kBoth},
    {Field::kMinCellIndex,      0x91, 5, 1, 0, 0.0f,     1.0f,   false, kBoth},
    {Field::kMaxTemp,           0x92, 0, 1, 0, 40.0f,    1.0f,   false, kBoth},
    {Field::kMaxTempSensor,     0x92, 1, 1, 0, 0.0f,     1.0f,   false, kBoth},
    {Field::kMinTemp,           0x92, 2, 1, 0, 40.0f,    1.0f,   false, kBoth},
    {Field::kMinTempSensor,     0x92, 3, 1, 0, 0.0f,     1.0f,   false, kBoth},
    {Field::kChargeState,       0x93, 0, 1, 0, 0.0f,     1.0f,   false, kBoth},
    {Field::kChargeMos,         0x93, 1, 1, 0, 0.0f,     1.0f,   false, kBoth},
    {Field::kDischargeMos,      0x93, 2, 1, 0, 0.0f,     1.0f,   false, kBoth},
    {Field::kRemainingCapacity, 0x93, 4, 4, 0, 0.0f,     0.001f, false, kBoth},  // mAh -> Ah
    {Field::kCellCount,         0x94, 0, 1, 0, 0.0f,     1.0f,   false, kBoth},
    {Field::kNtcCount,          0x94, 1, 1, 0, 0.0f,     1.0f,   false, kBoth},
    {Field::kChargerConnected,  0x94, 2, 1, 0, 0.0f,     1.0f,   false, kPython},
    {Field::kLoadConnected,     0x94, 3, 1, 0, 0.0f,     1.0f,   false, kPython},
    {Field::kCycles,            0x94, 5, 2, 0, 0.0f,     1.0f,   false, kPython},
    {Field::kCellVoltage,       0x95, 1, 2, 2, 0.0f,     0.001f, false, kBoth},  // 3 per frame
    {Field::kTemperature,       0x96, 1, 1, 1, 40.0f,    1.0f,   false, kBoth},  // 7 per frame
};

namespace {

constexpr int kCellsPerFrame = 3;
constexpr int kTempsPerFrame = 7;
constexpr int kCellFrames = (kSeriesCount + kCellsPerFrame - 1) / kCellsPerFrame;
constexpr int kTempFrames = (kBmsNtcCount + kTempsPerFrame - 1) / kTempsPerFrame;
constexpr uint32_t kAllCellsMask = (1UL << kSeriesCount) - 1UL;
constexpr uint32_t kAllTempFramesMask = (1UL << kTempFrames) - 1UL;
static_assert(kSeriesCount <= 32, "cell mask is 32 bits");

// Cell N (0-based) is bit N of the 64-bit big-endian data word (see the table notes).
bool balanceBit(const uint8_t* d, int cell) {
  const int byteFromEnd = cell / 8;  // bit 0 is the least significant bit of d[7]
  return (d[7 - byteFromEnd] >> (cell % 8)) & 1u;
}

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

uint32_t rawValue(const uint8_t* p, uint8_t width) {
  uint32_t v = 0;
  for (uint8_t i = 0; i < width; ++i) v = (v << 8) | p[i];
  return v;
}

bool inRange(float v, float lo, float hi) { return v >= lo && v <= hi; }

}  // namespace

const uint8_t kPollSequence[] = {kCmdSocVoltage, kCmdMinMaxCell,   kCmdMinMaxTemp,
                                 kCmdMosfet,     kCmdStatus,       kCmdCellVoltages,
                                 kCmdTemperatures, kCmdBalance,    kCmdFailure};
const size_t kPollCount = sizeof(kPollSequence) / sizeof(kPollSequence[0]);

const FieldSpec& spec(Field f) { return kFieldSpecs[static_cast<int>(f)]; }

float decodeField(Field f, const uint8_t* data, int slot) {
  const FieldSpec& s = spec(f);
  const uint32_t raw = rawValue(data + s.offset + s.stride * slot, s.width);
  return (static_cast<float>(raw) - s.rawOffset) * s.scale;
}

uint8_t checksum(const uint8_t* bytes, size_t n) {
  uint32_t sum = 0;
  for (size_t i = 0; i < n; ++i) sum += bytes[i];
  return static_cast<uint8_t>(sum & 0xFFu);
}

void buildRequest(uint8_t command, uint8_t out[kFrameLength], uint8_t hostAddress) {
  memset(out, 0, kFrameLength);
  out[0] = kStartByte;
  out[1] = hostAddress;
  out[2] = command;
  out[3] = kDataLength;
  out[kFrameLength - 1] = checksum(out, kFrameLength - 1);
}

// ------------------------------------------------------------------------------ Assembler
void Assembler::resync() {
  size_t start = 1;
  for (;;) {
    size_t i = start;
    while (i < len_ && buf_[i] != kStartByte) ++i;
    if (i >= len_) {
      len_ = 0;
      return;
    }
    memmove(buf_, buf_ + i, len_ - i);
    len_ -= i;
    const bool badAddress = len_ >= 2 && buf_[1] != kDalyReplyAddress;
    const bool badLength = len_ >= 4 && buf_[3] != kDataLength;
    if (!badAddress && !badLength) return;
    start = 1;
  }
}

bool Assembler::feed(uint8_t byte, uint32_t nowMs, uint8_t out[kFrameLength]) {
  if (len_ > 0 && (uint32_t)(nowMs - lastByteMs_) > kDalyInterByteTimeoutMs) {
    ++droppedPartials_;  // the rest of that frame never came
    len_ = 0;
  }
  lastByteMs_ = nowMs;
  if (len_ == 0 && byte != kStartByte) return false;
  buf_[len_++] = byte;

  if ((len_ == 2 && byte != kDalyReplyAddress) || (len_ == 4 && byte != kDataLength)) {
    ++headerErrors_;
    resync();
    return false;
  }
  if (len_ < kFrameLength) return false;

  if (checksum(buf_, kFrameLength - 1) == buf_[kFrameLength - 1]) {
    memcpy(out, buf_, kFrameLength);
    len_ = 0;
    return true;
  }
  ++checksumErrors_;
  resync();
  return false;
}

// ------------------------------------------------------------------------------ Decoder
const char* chargeStateName(int32_t state) {
  switch (state) {
    case 0: return "IDLE";
    case 1: return "CHARGE";
    case 2: return "DISCHARGE";
    default: return nullptr;
  }
}

bool Decoder::fresh(const Stamp& s, uint32_t nowMs) const {
  return s.has && (uint32_t)(nowMs - s.ms) < staleMs_;
}

void Decoder::beginRequest(uint8_t command) {
  if (command == kCmdCellVoltages) cellMask_ = 0;
  if (command == kCmdTemperatures) ntcFrameMask_ = 0;
}

bool Decoder::handleFrame(const uint8_t frame[kFrameLength], uint32_t nowMs) {
  const uint8_t command = frame[2];
  const uint8_t* d = frame + 4;
  bool complete = true;

  switch (command) {
    case kCmdSocVoltage: {
      const float v = decodeField(Field::kTotalVoltage, d);
      const float i = decodeField(Field::kCurrent, d);
      const float soc = decodeField(Field::kSoc, d);
      packVOk_ = inRange(v, kPackVoltageMinV, kPackVoltageMaxV);
      packV_ = v;
      current_ = i;
      socOk_ = inRange(soc, 0.0f, 100.0f);
      soc_ = soc;
      mark(s90_, nowMs);
      break;
    }
    case kCmdMinMaxCell:
      maxCellV_ = decodeField(Field::kMaxCellVoltage, d);
      maxCellIdx_ = static_cast<int32_t>(decodeField(Field::kMaxCellIndex, d));
      minCellV_ = decodeField(Field::kMinCellVoltage, d);
      minCellIdx_ = static_cast<int32_t>(decodeField(Field::kMinCellIndex, d));
      mark(s91_, nowMs);
      break;
    case kCmdMinMaxTemp:
      maxTemp_ = decodeField(Field::kMaxTemp, d);
      minTemp_ = decodeField(Field::kMinTemp, d);
      mark(s92_, nowMs);
      break;
    case kCmdMosfet:
      chargeState_ = static_cast<int32_t>(decodeField(Field::kChargeState, d));
      chargeMos_ = decodeField(Field::kChargeMos, d) != 0.0f;
      dischargeMos_ = decodeField(Field::kDischargeMos, d) != 0.0f;
      remainingAh_ = decodeField(Field::kRemainingCapacity, d);
      mark(s93_, nowMs);
      break;
    case kCmdStatus:
      cellCount_ = static_cast<int32_t>(decodeField(Field::kCellCount, d));
      ntcCount_ = static_cast<int32_t>(decodeField(Field::kNtcCount, d));
      charger_ = decodeField(Field::kChargerConnected, d) != 0.0f;
      load_ = decodeField(Field::kLoadConnected, d) != 0.0f;
      cycles_ = static_cast<int32_t>(decodeField(Field::kCycles, d));
      mark(s94_, nowMs);
      break;
    case kCmdCellVoltages: {
      complete = false;
      const int frameNo = d[0];
      if (frameNo < 1 || frameNo > kCellFrames) break;  // frames for cells this pack lacks
      for (int slot = 0; slot < kCellsPerFrame; ++slot) {
        const int cell = (frameNo - 1) * kCellsPerFrame + slot;
        if (cell >= kSeriesCount) break;
        const float v = decodeField(Field::kCellVoltage, d, slot);
        if (inRange(v, kCellVoltageMinV, kCellVoltageMaxV)) {
          cellScratch_[cell] = v;
          cellMask_ |= (1UL << cell);
        }
      }
      if (cellMask_ == kAllCellsMask) {  // every group of this request arrived
        memcpy(cells_v_, cellScratch_, sizeof(cells_v_));
        mark(cells_, nowMs);
        cellMask_ = 0;
        complete = true;
      }
      break;
    }
    case kCmdTemperatures: {
      complete = false;
      const int frameNo = d[0];
      if (frameNo < 1 || frameNo > kTempFrames) break;
      for (int slot = 0; slot < kTempsPerFrame; ++slot) {
        const int sensor = (frameNo - 1) * kTempsPerFrame + slot;
        if (sensor >= kBmsNtcCount) break;
        const bool present = d[1 + slot] != 0;  // raw 0 = -40 degC = no sensor (assumption)
        const float t = decodeField(Field::kTemperature, d, slot);
        ntcScratch_[sensor] = t;
        ntcScratchValid_[sensor] = present && inRange(t, kTempMinC, kTempMaxC);
      }
      ntcFrameMask_ |= (1UL << (frameNo - 1));
      if (ntcFrameMask_ == kAllTempFramesMask) {
        memcpy(ntc_, ntcScratch_, sizeof(ntc_));
        memcpy(ntcValid_, ntcScratchValid_, sizeof(ntcValid_));
        mark(ntcStamp_, nowMs);
        ntcFrameMask_ = 0;
        complete = true;
      }
      break;
    }
    case kCmdBalance:
      for (int c = 0; c < kSeriesCount; ++c) balancing_[c] = balanceBit(d, c);
      mark(s97_, nowMs);
      break;
    case kCmdFailure:
      memcpy(failure_, d, kFailureByteCount);
      faultCode_ = d[7];
      mark(s98_, nowMs);
      break;
    default:
      break;  // valid frame, unknown id: link alive, data ignored
  }

  ++validFrames_;
  mark(last_, nowMs);
  return complete;
}

void Decoder::snapshot(Snapshot& out, uint32_t nowMs) const {
  out = Snapshot();
  out.linkOk = fresh(last_, nowMs);
  if (!out.linkOk) return;  // everything null: UNAVAILABLE on the Pi

  if (fresh(s90_, nowMs)) {
    if (packVOk_) out.packVoltage.set(packV_);
    if (inRange(current_, kPackCurrentMinA, kPackCurrentMaxA)) out.current.set(current_);
    if (socOk_) out.soc.set(soc_);
  }
  if (fresh(s91_, nowMs)) {
    if (inRange(maxCellV_, kCellVoltageMinV, kCellVoltageMaxV)) out.maxCellVoltage.set(maxCellV_);
    if (inRange(minCellV_, kCellVoltageMinV, kCellVoltageMaxV)) out.minCellVoltage.set(minCellV_);
    if (maxCellIdx_ >= 1 && maxCellIdx_ <= kSeriesCount) out.maxCellIndex.set(maxCellIdx_);
    if (minCellIdx_ >= 1 && minCellIdx_ <= kSeriesCount) out.minCellIndex.set(minCellIdx_);
  }
  if (fresh(s92_, nowMs)) {
    if (inRange(maxTemp_, kTempMinC, kTempMaxC)) out.maxTemp.set(maxTemp_);
    if (inRange(minTemp_, kTempMinC, kTempMaxC)) out.minTemp.set(minTemp_);
  }
  if (fresh(s93_, nowMs)) {
    if (chargeStateName(chargeState_) != nullptr) out.chargeState.set(chargeState_);
    out.chargeMos.set(chargeMos_);
    out.dischargeMos.set(dischargeMos_);
    out.remainingAh.set(remainingAh_);
  }
  if (fresh(s94_, nowMs)) {
    out.cellCount.set(cellCount_);
    out.ntcCount.set(ntcCount_);
    out.chargerConnected.set(charger_);
    out.loadConnected.set(load_);
    out.cycles.set(cycles_);
  }
  if (fresh(cells_, nowMs)) {
    for (int c = 0; c < kSeriesCount; ++c) out.cellVoltages[c].set(cells_v_[c]);
  }
  if (fresh(ntcStamp_, nowMs)) {
    for (int k = 0; k < kBmsNtcCount; ++k) {
      if (ntcValid_[k]) out.ntc[k].set(ntc_[k]);
    }
  }
  if (fresh(s97_, nowMs)) {
    for (int c = 0; c < kSeriesCount; ++c) out.balancing[c].set(balancing_[c]);
  }
  if (fresh(s98_, nowMs)) {
    out.failureValid = true;
    memcpy(out.failure, failure_, kFailureByteCount);
    out.faultCode.set(faultCode_);
  }
}

// ------------------------------------------------------------------------------ Poller
Poller::Poller(uint32_t gapMs, uint32_t replyTimeoutMs) : gapMs_(gapMs), replyTimeoutMs_(replyTimeoutMs) {}

uint8_t Poller::next(uint32_t nowMs) {
  if (waiting_) {
    if ((uint32_t)(nowMs - sentMs_) < replyTimeoutMs_) return 0;
    ++timeouts_;  // no (complete) reply: move on, the data simply goes stale
    waiting_ = false;
    doneMs_ = nowMs;
  }
  if (started_ && (uint32_t)(nowMs - doneMs_) < gapMs_) return 0;
  started_ = true;
  current_ = kPollSequence[index_];
  index_ = (index_ + 1) % kPollCount;
  waiting_ = true;
  sentMs_ = nowMs;
  return current_;
}

void Poller::replyComplete(uint8_t command, uint32_t nowMs) {
  if (waiting_ && command == current_) {
    waiting_ = false;
    doneMs_ = nowMs;
  }
}

const char* failureBitName(uint8_t byteIndex, uint8_t bit) {
  if (byteIndex >= kFailureByteCount || bit >= 8) return nullptr;
  return kFailureNames[byteIndex][bit];
}

}  // namespace daly

#pragma once
/**
 * DALY Smart BMS UART protocol: framing, decoding, polling. Pure C++ (no Arduino), so it is
 * unit-tested on the host: `pio test -e native` (test/test_daly_protocol).
 *
 * Frame (13 bytes), request and reply alike:
 *   [0] 0xA5  [1] address (0x40 host request, 0x01 BMS reply)  [2] data id  [3] length = 8
 *   [4..11] 8 data bytes (zeros in a request)  [12] checksum = low byte of the sum of [0..11]
 *
 * Field layouts and scaling live in ONE table, kFieldSpecs (daly_protocol.cpp). None of it has
 * been checked against the official DALY "RS485+UART Protocol" document (not available while
 * writing this); every entry says which open-source implementations it agrees with and is
 * marked unverified. Confirm on the real BMS (docs/integration/BENCH_BRINGUP.md).
 *
 * Data is only ever reported while fresh: a field with no valid frame for staleMs is invalid
 * (JSON null, UNAVAILABLE on the Pi), never an old number.
 */
#include <stddef.h>
#include <stdint.h>

#include "board_config.h"
#include "telemetry_packet.h"

namespace daly {

constexpr uint8_t kStartByte = 0xA5;
constexpr uint8_t kDataLength = 8;
constexpr size_t kFrameLength = 13;
constexpr int kFailureByteCount = 7;

enum Command : uint8_t {
  kCmdSocVoltage = 0x90,   // total voltage, current, SOC
  kCmdMinMaxCell = 0x91,   // max / min group voltage and their index
  kCmdMinMaxTemp = 0x92,   // max / min temperature and their sensor
  kCmdMosfet = 0x93,       // charge state, MOS states, remaining capacity
  kCmdStatus = 0x94,       // cell / NTC count, charger, load, DIO, cycle count
  kCmdCellVoltages = 0x95, // group voltages, 3 per frame, multi-frame
  kCmdTemperatures = 0x96, // NTC temperatures, 7 per frame, multi-frame
  kCmdBalance = 0x97,      // balancing state per cell (bit field)
  kCmdFailure = 0x98,      // fault flags (7 bytes) + fault code
};

// Every field the decoder reads. The order matches kFieldSpecs.
enum class Field : uint8_t {
  kTotalVoltage,
  kCurrent,
  kSoc,
  kMaxCellVoltage,
  kMaxCellIndex,
  kMinCellVoltage,
  kMinCellIndex,
  kMaxTemp,
  kMaxTempSensor,
  kMinTemp,
  kMinTempSensor,
  kChargeState,
  kChargeMos,
  kDischargeMos,
  kRemainingCapacity,
  kCellCount,
  kNtcCount,
  kChargerConnected,
  kLoadConnected,
  kCycles,
  kCellVoltage,   // 0x95, per slot: offset + stride * slot
  kTemperature,   // 0x96, per slot
  kCount
};

struct FieldSpec {
  Field field;
  uint8_t command;
  uint8_t offset;   // first data byte (0-based within the 8 data bytes)
  uint8_t width;    // 1, 2 or 4 bytes, big-endian, unsigned
  uint8_t stride;   // multi-frame slots: byte step between slots (0 = single value)
  float rawOffset;  // value = (raw - rawOffset) * scale
  float scale;
  bool verified;    // checked against the official DALY protocol document
  const char* source;
};

extern const FieldSpec kFieldSpecs[static_cast<int>(Field::kCount)];
const FieldSpec& spec(Field f);
// (raw - rawOffset) * scale for slot 0 (or the given slot of a multi-frame field).
float decodeField(Field f, const uint8_t* data, int slot = 0);

uint8_t checksum(const uint8_t* bytes, size_t n);
void buildRequest(uint8_t command, uint8_t out[kFrameLength],
                  uint8_t hostAddress = bv_config::kDalyHostAddress);

// Byte-wise frame assembler. Resynchronises on the next 0xA5 after a bad header or checksum and
// drops a partial frame after an inter-byte gap, so a short or corrupted frame never swallows the
// frame behind it.
class Assembler {
 public:
  // Returns true when `out` holds a complete frame with a correct header and checksum.
  bool feed(uint8_t byte, uint32_t nowMs, uint8_t out[kFrameLength]);
  void reset() { len_ = 0; }
  uint32_t checksumErrors() const { return checksumErrors_; }
  uint32_t headerErrors() const { return headerErrors_; }
  uint32_t droppedPartials() const { return droppedPartials_; }

 private:
  void resync();
  uint8_t buf_[kFrameLength] = {0};
  size_t len_ = 0;
  uint32_t lastByteMs_ = 0;
  uint32_t checksumErrors_ = 0;
  uint32_t headerErrors_ = 0;
  uint32_t droppedPartials_ = 0;
};

enum class ChargeState : uint8_t { kIdle = 0, kCharge = 1, kDischarge = 2 };
const char* chargeStateName(int32_t state);  // "IDLE" | "CHARGE" | "DISCHARGE" | nullptr

struct Snapshot {
  bool linkOk = false;  // a valid frame (any data id) within staleMs
  OptionalFloat packVoltage;                             // V      (0x90)
  OptionalFloat current;                                 // A, + = discharge (0x90)
  OptionalFloat soc;                                     // %      (0x90)
  OptionalFloat maxCellVoltage, minCellVoltage;          // V      (0x91)
  OptionalInt maxCellIndex, minCellIndex;                // 1-based (0x91)
  OptionalFloat maxTemp, minTemp;                        // degC   (0x92)
  OptionalInt chargeState;                               // ChargeState (0x93)
  OptionalBool chargeMos, dischargeMos;                  // (0x93)
  OptionalFloat remainingAh;                             // Ah     (0x93)
  OptionalInt cellCount, ntcCount;                       // (0x94)
  OptionalBool chargerConnected, loadConnected;          // (0x94)
  OptionalInt cycles;                                    // (0x94)
  OptionalFloat cellVoltages[bv_config::kSeriesCount];   // V      (0x95)
  OptionalFloat ntc[bv_config::kBmsNtcCount];            // degC   (0x96)
  OptionalBool balancing[bv_config::kSeriesCount];       // (0x97)
  bool failureValid = false;                             // (0x98)
  uint8_t failure[kFailureByteCount] = {0, 0, 0, 0, 0, 0, 0};
  OptionalInt faultCode;                                 // 0x98 byte 7, meaning unverified
};

// Keeps the latest value of every field with its time, and reports only fresh ones.
class Decoder {
 public:
  explicit Decoder(uint32_t staleMs = bv_config::kBmsStaleMs) : staleMs_(staleMs) {}
  // A new request for `command` was sent: a multi-frame collection starts again.
  void beginRequest(uint8_t command);
  // Takes a frame that passed Assembler::feed. Returns true when it completed the reply to its
  // command (single-frame commands: always; 0x95 / 0x96: once every expected frame arrived).
  bool handleFrame(const uint8_t frame[kFrameLength], uint32_t nowMs);
  void snapshot(Snapshot& out, uint32_t nowMs) const;
  uint32_t validFrames() const { return validFrames_; }

 private:
  struct Stamp {
    bool has = false;
    uint32_t ms = 0;
  };
  bool fresh(const Stamp& s, uint32_t nowMs) const;
  static void mark(Stamp& s, uint32_t nowMs) {
    s.has = true;
    s.ms = nowMs;
  }

  uint32_t staleMs_;
  uint32_t validFrames_ = 0;
  Stamp last_;
  Stamp s90_, s91_, s92_, s93_, s94_, cells_, ntcStamp_, s97_, s98_;
  float packV_ = 0, current_ = 0, soc_ = 0;
  bool socOk_ = false, packVOk_ = false;
  float maxCellV_ = 0, minCellV_ = 0, maxTemp_ = 0, minTemp_ = 0;
  int32_t maxCellIdx_ = 0, minCellIdx_ = 0;
  int32_t chargeState_ = 0;
  bool chargeMos_ = false, dischargeMos_ = false;
  float remainingAh_ = 0;
  int32_t cellCount_ = 0, ntcCount_ = 0, cycles_ = 0;
  bool charger_ = false, load_ = false;
  float cells_v_[bv_config::kSeriesCount] = {0};
  float cellScratch_[bv_config::kSeriesCount] = {0};
  uint32_t cellMask_ = 0;
  float ntc_[bv_config::kBmsNtcCount] = {0};
  bool ntcValid_[bv_config::kBmsNtcCount] = {false};
  float ntcScratch_[bv_config::kBmsNtcCount] = {0};
  bool ntcScratchValid_[bv_config::kBmsNtcCount] = {false};
  uint32_t ntcFrameMask_ = 0;
  bool balancing_[bv_config::kSeriesCount] = {false};
  uint8_t failure_[kFailureByteCount] = {0};
  int32_t faultCode_ = 0;
};

// One request at a time: sends the next command when the previous reply completed or timed out,
// after a short gap. Never waits; the caller asks every loop.
class Poller {
 public:
  Poller(uint32_t gapMs = bv_config::kDalyRequestGapMs,
         uint32_t replyTimeoutMs = bv_config::kDalyReplyTimeoutMs);
  // The command to send now, or 0.
  uint8_t next(uint32_t nowMs);
  void replyComplete(uint8_t command, uint32_t nowMs);
  // True only for the command of the request that is outstanding. The DALY checksum is one byte,
  // so roughly 1 in 256 corrupted frames passes it; a frame must also answer our request.
  bool expects(uint8_t command) const { return waiting_ && command == current_; }
  uint32_t timeouts() const { return timeouts_; }
  bool waiting() const { return waiting_; }

 private:
  uint32_t gapMs_, replyTimeoutMs_;
  size_t index_ = 0;
  bool waiting_ = false;
  bool started_ = false;
  uint8_t current_ = 0;
  uint32_t sentMs_ = 0;
  uint32_t doneMs_ = 0;
  uint32_t timeouts_ = 0;
};

extern const uint8_t kPollSequence[];
extern const size_t kPollCount;

// Name of a 0x98 failure bit, or nullptr if reserved / unknown (names unverified).
const char* failureBitName(uint8_t byteIndex, uint8_t bit);

}  // namespace daly

#include "packet.h"

#include <stdarg.h>
#include <stdio.h>

#include "board_config.h"

namespace packet {
namespace {

using namespace bv_config;

// Bounded append-only writer. Once anything does not fit, ok() stays false.
class Writer {
 public:
  Writer(char* buf, size_t capacity) : buf_(buf), cap_(capacity), len_(0), ok_(capacity > 0) {
    if (ok_) buf_[0] = '\0';
  }

  void fmt(const char* format, ...) {
    if (!ok_) return;
    va_list args;
    va_start(args, format);
    const int n = vsnprintf(buf_ + len_, cap_ - len_, format, args);
    va_end(args);
    if (n < 0 || (size_t)n >= cap_ - len_) {
      ok_ = false;
      return;
    }
    len_ += (size_t)n;
  }

  void raw(const char* s) { fmt("%s", s); }

  void optFloat(const OptionalFloat& v, int decimals) {
    if (v.valid) {
      fmt("%.*f", decimals, (double)v.value);
    } else {
      raw("null");
    }
  }

  void optBool(const OptionalBool& v) { raw(!v.valid ? "null" : (v.value ? "true" : "false")); }

  void optInt(const OptionalInt& v) {
    if (v.valid) {
      fmt("%ld", (long)v.value);
    } else {
      raw("null");
    }
  }

  void floatArray(const OptionalFloat* values, int count, int decimals) {
    raw("[");
    for (int i = 0; i < count; ++i) {
      if (i > 0) raw(",");
      optFloat(values[i], decimals);
    }
    raw("]");
  }

  bool ok() const { return ok_; }
  size_t len() const { return len_; }

 private:
  char* buf_;
  size_t cap_;
  size_t len_;
  bool ok_;
};

// Comma management for a JSON array of strings. Every string written here is a fixed token,
// so no JSON escaping is needed.
class StringList {
 public:
  explicit StringList(Writer& w) : w_(w), first_(true) { w_.raw("["); }
  void add(const char* s) { addf("%s", s); }
  void addf(const char* format, ...) {
    if (!w_.ok()) return;
    char item[64];
    va_list args;
    va_start(args, format);
    vsnprintf(item, sizeof(item), format, args);
    va_end(args);
    w_.fmt("%s\"%s\"", first_ ? "" : ",", item);
    first_ = false;
  }
  void close() { w_.raw("]"); }

 private:
  Writer& w_;
  bool first_;
};

void writeVector(Writer& w, const OptionalFloat* v, int decimals) {
  w.raw("{\"x\":");
  w.optFloat(v[0], decimals);
  w.raw(",\"y\":");
  w.optFloat(v[1], decimals);
  w.raw(",\"z\":");
  w.optFloat(v[2], decimals);
  w.raw("}");
}

void writeBms(Writer& w, const daly::Snapshot& b) {
  w.raw("{\"cell_voltages\":");
  w.floatArray(b.cellVoltages, kSeriesCount, 3);
  w.raw(",\"soc\":");
  w.optFloat(b.soc, 1);
  w.raw(",\"chg_mos\":");
  w.optBool(b.chargeMos);
  w.raw(",\"dsg_mos\":");
  w.optBool(b.dischargeMos);
  // protection_flags is always a list. When the 0x98 data is unknown (no fresh frame) it is []
  // and error_flags carries BMS_LINK_LOST or BMS_FLAGS_STALE, so "unknown" is never "no fault".
  w.raw(",\"protection_flags\":");
  StringList flags(w);
  if (b.failureValid) {
    for (uint8_t byteIndex = 0; byteIndex < daly::kFailureByteCount; ++byteIndex) {
      for (uint8_t bit = 0; bit < 8; ++bit) {
        if ((b.failure[byteIndex] & (1u << bit)) == 0) continue;
        const char* name = daly::failureBitName(byteIndex, bit);
        if (name != nullptr) {
          flags.add(name);
        } else {
          flags.addf("DALY_B%u_BIT%u", (unsigned)byteIndex, (unsigned)bit);
        }
      }
    }
  }
  flags.close();
  w.raw(",\"cycles\":");
  w.optInt(b.cycles);
  w.raw(",\"ntc\":");
  w.floatArray(b.ntc, kBmsNtcCount, 0);
  w.raw("}");
}

void writeErrorFlags(Writer& w, const Inputs& in) {
  const sensor_io::Readings& s = *in.sensors;
  const daly::Snapshot& b = *in.bms;
  const alarms::Result& a = *in.alarm;

  StringList flags(w);
  for (uint8_t bit = 0; bit < sensor_io::FAULT_COUNT; ++bit) {
    if (s.faults & (1UL << bit)) flags.add(sensor_io::faultName(bit));
  }
  if (!b.linkOk) {
    flags.add("BMS_LINK_LOST");
  } else if (!b.failureValid) {
    flags.add("BMS_FLAGS_STALE");
  }
  if (in.heartbeatLost) flags.add("PI_HEARTBEAT_LOST");
  for (uint8_t bit = 0; bit < alarms::ALARM_COUNT; ++bit) {
    if (a.criticalMask & (1UL << bit)) flags.addf("LOCAL_CRIT_%s", alarms::alarmName(bit));
    if (a.warningMask & (1UL << bit)) flags.addf("LOCAL_WARN_%s", alarms::alarmName(bit));
  }
  if (in.skippedCycles > 0) flags.addf("NO_DATA_CYCLES_SKIPPED:%lu", (unsigned long)in.skippedCycles);
  if (in.droppedFrames > 0) flags.addf("FRAMES_DROPPED_OVERFLOW:%lu", (unsigned long)in.droppedFrames);
  flags.close();
}

}  // namespace

size_t serialize(const Inputs& in, char* buf, size_t capacity) {
  if (in.sensors == nullptr || in.bms == nullptr || in.alarm == nullptr) return 0;
  const sensor_io::Readings& s = *in.sensors;
  Writer w(buf, capacity);

  w.fmt("{\"schema_version\":\"%s\",\"device_id\":\"%s\",\"sequence\":%lu,\"uptime_ms\":%llu",
        kSchemaVersion, kDeviceId, (unsigned long)in.sequence, (unsigned long long)in.uptimeMs);
  // Only called when at least one read succeeded this cycle (see main.cpp).
  w.fmt(",\"source\":\"%s\"", kSourceHardware);

  w.raw(",\"pack_voltage\":");
  w.optFloat(s.packVoltage, 3);
  w.raw(",\"pack_current\":");
  w.optFloat(s.packCurrent, 3);
  OptionalFloat power;
  if (s.packVoltage.valid && s.packCurrent.valid) power.set(s.packVoltage.value * s.packCurrent.value);
  w.raw(",\"power\":");
  w.optFloat(power, 2);
  w.raw(",\"state_of_charge\":null");  // the Pi computes SoC (coulomb counting + OCV)

  w.raw(",\"temperatures\":{");
  for (int t = 0; t < kTempProbeCount; ++t) {
    w.fmt("%s\"%s\":", t == 0 ? "" : ",", kTempPacketKeys[t]);
    w.optFloat(s.temps[t], 2);
  }
  w.raw("}");

  w.raw(",\"accelerometer\":");
  writeVector(w, s.accel, 3);
  w.raw(",\"gyroscope\":");
  writeVector(w, s.gyro, 2);

  w.raw(",\"group_voltages\":");
  w.floatArray(s.groups, kSeriesCount, 3);
  w.raw(",\"cell_voltages\":");  // v1.0 compatibility: same values as group_voltages
  w.floatArray(s.groups, kSeriesCount, 3);

  w.raw(",\"current_acs758\":");
  w.optFloat(s.currentAcs758, 3);
  w.fmt(",\"load_on\":%s", in.loadOn ? "true" : "false");

  w.raw(",\"bms\":");
  writeBms(w, *in.bms);

  w.raw(",\"error_flags\":");
  writeErrorFlags(w, in);
  w.raw("}");

  return w.ok() ? w.len() : 0;
}

}  // namespace packet

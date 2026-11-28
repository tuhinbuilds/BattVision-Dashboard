#pragma once
/**
 * Telemetry packet v1.1 serializer: one JSON object per line, fixed char buffer + snprintf,
 * no heap allocation. Nulls are JSON null. No timestamp: the Raspberry Pi stamps received_at.
 */
#include <stddef.h>
#include <stdint.h>

#include "alarms.h"
#include "daly_bms.h"
#include "sensors.h"

namespace packet {

struct Inputs {
  uint32_t sequence = 0;
  uint64_t uptimeMs = 0;
  const sensor_io::Readings* sensors = nullptr;
  const daly::Snapshot* bms = nullptr;
  const alarms::Result* alarm = nullptr;
  bool loadOn = false;
  bool heartbeatLost = false;
  uint32_t skippedCycles = 0;   // cycles skipped (no sensor data) since the previous frame
  uint32_t droppedFrames = 0;   // frames dropped (buffer overflow) since the previous frame
};

// Writes the frame (without the trailing newline) into buf. Returns its length, or 0 if the
// buffer was too small (the frame must then be dropped, never sent truncated).
size_t serialize(const Inputs& in, char* buf, size_t capacity);

// Status line (not telemetry: it has "type" and no "sequence", so the Pi routes it as a device
// message). Sent at boot ("BOOT"), every kStatusIntervalMs ("PERIODIC") and on STATUS ("REQUEST").
size_t serializeStatus(const char* event, uint64_t uptimeMs, char* buf, size_t capacity);

}  // namespace packet

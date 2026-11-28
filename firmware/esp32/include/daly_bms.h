#pragma once
/**
 * DALY Smart BMS 4S UART driver (Serial1; pins and baud from board_config.h).
 *
 * The protocol itself (framing, checksum, resync, scaling table, multi-frame replies, timeouts,
 * staleness) is in lib/bv_core/daly_protocol and is unit-tested on the host. This file only moves
 * bytes: it never blocks, sends one request at a time, and accepts a reply only if it answers
 * the request that is outstanding.
 *
 * The DALY BMS is the ONLY protection authority. This module only reads it. Every field is null
 * until a valid frame for it arrived and goes back to null kBmsStaleMs after the last one.
 */
#include <stdint.h>

#include "daly_protocol.h"

namespace daly {

struct Stats {
  uint32_t validFrames = 0;
  uint32_t checksumErrors = 0;
  uint32_t headerErrors = 0;
  uint32_t droppedPartials = 0;  // a frame stopped mid-way (inter-byte timeout)
  uint32_t timeouts = 0;         // requests without a complete reply
  uint32_t unexpected = 0;       // valid frames that did not answer the outstanding request
};

void begin();
// Non-blocking: drains the UART (bounded) and sends the next request when due. Call every loop.
void poll(uint32_t nowMs);
void snapshot(Snapshot& out, uint32_t nowMs);
// Monotonic count of accepted frames (tells the 1 Hz cycle whether the BMS answered).
uint32_t validFrameCount();
Stats stats();

}  // namespace daly

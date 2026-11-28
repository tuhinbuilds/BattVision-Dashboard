#include "daly_bms.h"

#include <Arduino.h>
#include <HardwareSerial.h>

#include "board_config.h"

namespace daly {
namespace {

using namespace bv_config;

HardwareSerial& gUart = Serial1;
Assembler gAssembler;
Decoder gDecoder(kBmsStaleMs);
Poller gPoller(kDalyRequestGapMs, kDalyReplyTimeoutMs);
uint32_t gAccepted = 0;
uint32_t gUnexpected = 0;

}  // namespace

void begin() {
  // HardwareSerial::begin(baud, config, rxPin, txPin)
  gUart.begin(kDalyBaud, SERIAL_8N1, kDalyUartRxPin, kDalyUartTxPin);
  // HARDWARE: some DALY units sleep after inactivity and only answer on UART after a wake-up
  // (button, charger or load); confirm on the real BMS (BENCH_BRINGUP.md, DALY step).
}

void poll(uint32_t nowMs) {
  uint8_t frame[kFrameLength];
  int budget = 64;  // bounded work per loop; 9600 baud is ~1 byte/ms
  while (budget-- > 0 && gUart.available() > 0) {
    const int c = gUart.read();
    if (c < 0) break;
    if (!gAssembler.feed(static_cast<uint8_t>(c), nowMs, frame)) continue;
    const uint8_t command = frame[2];
    if (!gPoller.expects(command)) {
      ++gUnexpected;  // late reply or a corrupted frame that happened to pass the checksum
      continue;
    }
    ++gAccepted;
    if (gDecoder.handleFrame(frame, nowMs)) gPoller.replyComplete(command, nowMs);
  }

  const uint8_t command = gPoller.next(nowMs);
  if (command != 0) {
    uint8_t request[kFrameLength];
    buildRequest(command, request, kDalyHostAddress);
    gDecoder.beginRequest(command);
    gUart.write(request, kFrameLength);  // 13 bytes fit the UART FIFO: does not block
  }
}

void snapshot(Snapshot& out, uint32_t nowMs) { gDecoder.snapshot(out, nowMs); }

uint32_t validFrameCount() { return gAccepted; }

Stats stats() {
  Stats s;
  s.validFrames = gAccepted;
  s.checksumErrors = gAssembler.checksumErrors();
  s.headerErrors = gAssembler.headerErrors();
  s.droppedPartials = gAssembler.droppedPartials();
  s.timeouts = gPoller.timeouts();
  s.unexpected = gUnexpected;
  return s;
}

}  // namespace daly

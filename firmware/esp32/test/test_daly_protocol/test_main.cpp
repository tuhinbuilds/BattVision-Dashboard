// Host tests for the DALY UART protocol (pio test -e native -f test_daly_protocol).
#include <string.h>
#include <unity.h>

#include "daly_protocol.h"

using namespace daly;

namespace {

// A reply frame from the BMS (address 0x01) with a correct checksum.
void reply(uint8_t command, const uint8_t data[8], uint8_t out[kFrameLength]) {
  out[0] = kStartByte;
  out[1] = bv_config::kDalyReplyAddress;
  out[2] = command;
  out[3] = kDataLength;
  memcpy(out + 4, data, 8);
  out[12] = checksum(out, 12);
}

// Feeds bytes 1 ms apart; returns how many complete frames came out, handing each to the decoder.
int feedAll(Assembler& a, Decoder& d, const uint8_t* bytes, size_t n, uint32_t& t) {
  int frames = 0;
  uint8_t frame[kFrameLength];
  for (size_t i = 0; i < n; ++i) {
    if (a.feed(bytes[i], t++, frame)) {
      d.handleFrame(frame, t);
      ++frames;
    }
  }
  return frames;
}

}  // namespace

void setUp() {}
void tearDown() {}

void test_request_frame_and_checksum() {
  uint8_t req[kFrameLength];
  buildRequest(kCmdSocVoltage, req);
  const uint8_t expected[kFrameLength] = {0xA5, 0x40, 0x90, 0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0x7D};
  TEST_ASSERT_EQUAL_UINT8_ARRAY(expected, req, kFrameLength);  // A5+40+90+08 = 0x17D -> 0x7D
}

void test_scaling_table_is_complete_and_unverified() {
  for (int i = 0; i < static_cast<int>(Field::kCount); ++i) {
    TEST_ASSERT_EQUAL(i, static_cast<int>(kFieldSpecs[i].field));  // table order = enum order
    TEST_ASSERT_FALSE(kFieldSpecs[i].verified);                    // nothing checked against the doc yet
    TEST_ASSERT_NOT_NULL(kFieldSpecs[i].source);
  }
}

void test_decode_0x90_voltage_current_soc() {
  // 13.2 V (132), +5.1 A discharge (30051), SOC 75.5 % (755)
  const uint8_t data[8] = {0x00, 0x84, 0x00, 0x00, 0x75, 0x63, 0x02, 0xF3};
  uint8_t f[kFrameLength];
  reply(kCmdSocVoltage, data, f);
  Assembler a;
  Decoder d;
  uint32_t t = 1000;
  TEST_ASSERT_EQUAL(1, feedAll(a, d, f, sizeof(f), t));
  Snapshot s;
  d.snapshot(s, t);
  TEST_ASSERT_TRUE(s.linkOk);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 13.2f, s.packVoltage.value);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 5.1f, s.current.value);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 75.5f, s.soc.value);
  TEST_ASSERT_FALSE(s.cellVoltages[0].valid);  // nothing else was received: null, not 0
}

void test_decode_single_frame_commands() {
  Assembler a;
  Decoder d;
  uint32_t t = 0;
  uint8_t f[kFrameLength];
  const uint8_t d91[8] = {0x0D, 0x48, 0x02, 0x0C, 0xE4, 0x04, 0, 0};  // 3.400 V on 2, 3.300 V on 4
  reply(kCmdMinMaxCell, d91, f);
  feedAll(a, d, f, sizeof(f), t);
  const uint8_t d92[8] = {0x47, 0x01, 0x41, 0x02, 0, 0, 0, 0};  // 31 degC (#1), 25 degC (#2)
  reply(kCmdMinMaxTemp, d92, f);
  feedAll(a, d, f, sizeof(f), t);
  const uint8_t d93[8] = {0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x46, 0x50};  // discharge, MOS on, 18.000 Ah
  reply(kCmdMosfet, d93, f);
  feedAll(a, d, f, sizeof(f), t);
  const uint8_t d94[8] = {0x04, 0x02, 0x00, 0x01, 0x00, 0x00, 0x15, 0x00};  // 4 cells, 2 NTC, 21 cycles
  reply(kCmdStatus, d94, f);
  feedAll(a, d, f, sizeof(f), t);
  const uint8_t d97[8] = {0, 0, 0, 0, 0, 0, 0, 0x05};  // cells 1 and 3 balancing
  reply(kCmdBalance, d97, f);
  feedAll(a, d, f, sizeof(f), t);
  const uint8_t d98[8] = {0x04, 0, 0, 0, 0, 0, 0, 0x07};  // CELL_UV_L1, fault code 7
  reply(kCmdFailure, d98, f);
  feedAll(a, d, f, sizeof(f), t);

  Snapshot s;
  d.snapshot(s, t);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 3.4f, s.maxCellVoltage.value);
  TEST_ASSERT_EQUAL(2, s.maxCellIndex.value);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 3.3f, s.minCellVoltage.value);
  TEST_ASSERT_EQUAL(4, s.minCellIndex.value);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 31.0f, s.maxTemp.value);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 25.0f, s.minTemp.value);
  TEST_ASSERT_EQUAL_STRING("DISCHARGE", chargeStateName(s.chargeState.value));
  TEST_ASSERT_TRUE(s.chargeMos.value && s.dischargeMos.value);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 18.0f, s.remainingAh.value);
  TEST_ASSERT_EQUAL(4, s.cellCount.value);
  TEST_ASSERT_EQUAL(2, s.ntcCount.value);
  TEST_ASSERT_TRUE(s.loadConnected.value);
  TEST_ASSERT_FALSE(s.chargerConnected.value);
  TEST_ASSERT_EQUAL(21, s.cycles.value);
  TEST_ASSERT_TRUE(s.balancing[0].value);
  TEST_ASSERT_FALSE(s.balancing[1].value);
  TEST_ASSERT_TRUE(s.balancing[2].value);
  TEST_ASSERT_TRUE(s.failureValid);
  TEST_ASSERT_EQUAL_HEX8(0x04, s.failure[0]);
  TEST_ASSERT_EQUAL_STRING("CELL_UV_L1", failureBitName(0, 2));
  TEST_ASSERT_EQUAL(7, s.faultCode.value);
}

void test_multi_frame_cells_and_temperatures() {
  Assembler a;
  Decoder d;
  uint32_t t = 0;
  uint8_t f[kFrameLength];
  d.beginRequest(kCmdCellVoltages);
  const uint8_t c1[8] = {1, 0x0C, 0xE4, 0x0C, 0xE5, 0x0C, 0xE6, 0};  // 3.300 3.301 3.302
  reply(kCmdCellVoltages, c1, f);
  feedAll(a, d, f, sizeof(f), t);
  Snapshot s;
  d.snapshot(s, t);
  TEST_ASSERT_FALSE(s.cellVoltages[0].valid);  // incomplete set: no partial groups reported
  const uint8_t c2[8] = {2, 0x0C, 0xE7, 0, 0, 0, 0, 0};  // 3.303 (slots for cells 5, 6 ignored)
  reply(kCmdCellVoltages, c2, f);
  uint8_t frame[kFrameLength];
  bool complete = false;
  for (size_t i = 0; i < sizeof(f); ++i) {
    if (a.feed(f[i], t++, frame)) complete = d.handleFrame(frame, t);
  }
  TEST_ASSERT_TRUE(complete);
  d.snapshot(s, t);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 3.300f, s.cellVoltages[0].value);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 3.303f, s.cellVoltages[3].value);

  d.beginRequest(kCmdTemperatures);
  const uint8_t tf[8] = {1, 0x41, 0x00, 0, 0, 0, 0, 0};  // NTC1 25 degC, NTC2 raw 0 = absent
  reply(kCmdTemperatures, tf, f);
  feedAll(a, d, f, sizeof(f), t);
  d.snapshot(s, t);
  TEST_ASSERT_TRUE(s.ntc[0].valid);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 25.0f, s.ntc[0].value);
  TEST_ASSERT_FALSE(s.ntc[1].valid);
}

void test_corrupted_checksum_is_rejected() {
  const uint8_t data[8] = {0x00, 0x84, 0x00, 0x00, 0x75, 0x63, 0x02, 0xF3};
  uint8_t f[kFrameLength];
  reply(kCmdSocVoltage, data, f);
  f[12] ^= 0x01;
  Assembler a;
  Decoder d;
  uint32_t t = 0;
  TEST_ASSERT_EQUAL(0, feedAll(a, d, f, sizeof(f), t));
  TEST_ASSERT_EQUAL_UINT32(1, a.checksumErrors());
  Snapshot s;
  d.snapshot(s, t);
  TEST_ASSERT_FALSE(s.linkOk);
  TEST_ASSERT_FALSE(s.packVoltage.valid);
}

void test_short_frame_does_not_swallow_the_next_one() {
  const uint8_t data[8] = {0x00, 0x84, 0x00, 0x00, 0x75, 0x63, 0x02, 0xF3};
  uint8_t good[kFrameLength];
  reply(kCmdSocVoltage, data, good);
  const uint8_t d93[8] = {0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x46, 0x50};
  uint8_t cut[kFrameLength];
  reply(kCmdMosfet, d93, cut);
  uint8_t stream[8 + kFrameLength];
  memcpy(stream, cut, 8);  // a 0x93 reply cut after 8 bytes, then a complete 0x90 reply
  memcpy(stream + 8, good, kFrameLength);
  Assembler a;
  Decoder d;
  uint32_t t = 0;
  TEST_ASSERT_EQUAL(1, feedAll(a, d, stream, sizeof(stream), t));
  TEST_ASSERT_EQUAL_UINT32(1, a.checksumErrors());
  Snapshot s;
  d.snapshot(s, t);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, 13.2f, s.packVoltage.value);
}

void test_inter_byte_timeout_drops_a_partial_frame() {
  const uint8_t data[8] = {0x00, 0x84, 0x00, 0x00, 0x75, 0x63, 0x02, 0xF3};
  uint8_t good[kFrameLength];
  reply(kCmdSocVoltage, data, good);
  Assembler a;
  uint8_t out[kFrameLength];
  uint32_t t = 0;
  for (int i = 0; i < 6; ++i) TEST_ASSERT_FALSE(a.feed(good[i], t++, out));
  t += bv_config::kDalyInterByteTimeoutMs + 5;  // the sender stopped mid-frame
  bool got = false;
  for (size_t i = 0; i < kFrameLength; ++i) got = a.feed(good[i], t++, out) || got;
  TEST_ASSERT_TRUE(got);
  TEST_ASSERT_EQUAL_UINT32(1, a.droppedPartials());
}

void test_wrong_address_and_length_are_rejected() {
  const uint8_t data[8] = {0x00, 0x84, 0x00, 0x00, 0x75, 0x63, 0x02, 0xF3};
  uint8_t f[kFrameLength];
  reply(kCmdSocVoltage, data, f);
  f[1] = 0x40;  // our own request echoed back (host address), not a BMS reply
  f[12] = checksum(f, 12);
  Assembler a;
  Decoder d;
  uint32_t t = 0;
  TEST_ASSERT_EQUAL(0, feedAll(a, d, f, sizeof(f), t));
  TEST_ASSERT_TRUE(a.headerErrors() >= 1);
}

void test_poller_only_expects_the_outstanding_reply() {
  // The 8-bit checksum lets about 1 in 256 corrupted frames through; a reply is therefore also
  // required to answer the request that is outstanding (daly_bms.cpp drops any other).
  Poller p(100, 250);
  TEST_ASSERT_FALSE(p.expects(kCmdSocVoltage));  // nothing sent yet
  TEST_ASSERT_EQUAL_HEX8(kCmdSocVoltage, p.next(0));
  TEST_ASSERT_TRUE(p.expects(kCmdSocVoltage));
  TEST_ASSERT_FALSE(p.expects(kCmdMosfet));
  p.replyComplete(kCmdSocVoltage, 20);
  TEST_ASSERT_FALSE(p.expects(kCmdSocVoltage));  // a late duplicate is not accepted
}

void test_poller_times_out_and_moves_on() {
  Poller p(100, 250);
  TEST_ASSERT_EQUAL_HEX8(kCmdSocVoltage, p.next(0));
  TEST_ASSERT_EQUAL_HEX8(0, p.next(100));  // waiting for the reply
  TEST_ASSERT_EQUAL_HEX8(0, p.next(249));
  // No reply: at 250 ms the request times out, and after the gap the next command goes out.
  TEST_ASSERT_EQUAL_HEX8(0, p.next(250));
  TEST_ASSERT_EQUAL_UINT32(1, p.timeouts());
  TEST_ASSERT_EQUAL_HEX8(kCmdMinMaxCell, p.next(350));
  p.replyComplete(kCmdMinMaxCell, 380);
  TEST_ASSERT_EQUAL_HEX8(0, p.next(400));
  TEST_ASSERT_EQUAL_HEX8(kCmdMinMaxTemp, p.next(480));
  TEST_ASSERT_EQUAL_UINT32(1, p.timeouts());
}

void test_stale_data_becomes_unavailable() {
  const uint8_t data[8] = {0x00, 0x84, 0x00, 0x00, 0x75, 0x63, 0x02, 0xF3};
  uint8_t f[kFrameLength];
  reply(kCmdSocVoltage, data, f);
  Assembler a;
  Decoder d(5000);
  uint32_t t = 10000;
  feedAll(a, d, f, sizeof(f), t);
  Snapshot s;
  d.snapshot(s, t + 4000);
  TEST_ASSERT_TRUE(s.soc.valid);
  d.snapshot(s, t + 5000);  // BMS silent for 5 s: no old numbers, everything null
  TEST_ASSERT_FALSE(s.linkOk);
  TEST_ASSERT_FALSE(s.soc.valid);
  TEST_ASSERT_FALSE(s.packVoltage.valid);
}

void test_out_of_range_values_are_null() {
  const uint8_t data[8] = {0x00, 0x84, 0x00, 0x00, 0x75, 0x63, 0x07, 0xD0};  // SOC 200.0 %
  uint8_t f[kFrameLength];
  reply(kCmdSocVoltage, data, f);
  Assembler a;
  Decoder d;
  uint32_t t = 0;
  feedAll(a, d, f, sizeof(f), t);
  Snapshot s;
  d.snapshot(s, t);
  TEST_ASSERT_FALSE(s.soc.valid);
  TEST_ASSERT_TRUE(s.packVoltage.valid);
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_request_frame_and_checksum);
  RUN_TEST(test_scaling_table_is_complete_and_unverified);
  RUN_TEST(test_decode_0x90_voltage_current_soc);
  RUN_TEST(test_decode_single_frame_commands);
  RUN_TEST(test_multi_frame_cells_and_temperatures);
  RUN_TEST(test_corrupted_checksum_is_rejected);
  RUN_TEST(test_short_frame_does_not_swallow_the_next_one);
  RUN_TEST(test_inter_byte_timeout_drops_a_partial_frame);
  RUN_TEST(test_wrong_address_and_length_are_rejected);
  RUN_TEST(test_poller_only_expects_the_outstanding_reply);
  RUN_TEST(test_poller_times_out_and_moves_on);
  RUN_TEST(test_stale_data_becomes_unavailable);
  RUN_TEST(test_out_of_range_values_are_null);
  return UNITY_END();
}

// Host tests for the load failsafes and sensor bring-up logic (pio test -e native -f test_core).
#include <string.h>
#include <unity.h>

#include "bringup.h"
#include "load_safety.h"

using namespace bv_config;

void setUp() {}
void tearDown() {}

namespace {
safety::Inputs normal() {
  safety::Inputs in;
  in.inaPackVoltage.set(12.9f);
  for (int g = 0; g < kSeriesCount; ++g) in.dalyGroups[g].set(3.22f);
  in.heatsinkC.set(55.0f);
  return in;
}
}  // namespace

void test_failsafe_none_in_normal_discharge() {
  TEST_ASSERT_EQUAL(static_cast<int>(safety::CutReason::kNone), static_cast<int>(safety::evaluate(normal())));
}

void test_failsafe_pack_cutoff_uses_ina_then_daly() {
  safety::Inputs in = normal();
  in.inaPackVoltage.set(9.99f);
  TEST_ASSERT_EQUAL_STRING("PACK_CUTOFF", safety::reasonName(safety::evaluate(in)));
  in.inaPackVoltage.set(10.0f);  // strict: exactly at the cut-off is not below it
  TEST_ASSERT_NULL(safety::reasonName(safety::evaluate(in)));
  in.inaPackVoltage.clear();     // INA226 missing: the DALY total voltage decides
  in.dalyPackVoltage.set(9.9f);
  TEST_ASSERT_EQUAL_STRING("PACK_CUTOFF", safety::reasonName(safety::evaluate(in)));
  TEST_ASSERT_TRUE(safety::isCutoff(safety::CutReason::kPackCutoff));
}

void test_failsafe_group_cutoff_from_daly() {
  safety::Inputs in = normal();
  in.dalyGroups[2].set(2.49f);
  TEST_ASSERT_EQUAL_STRING("GROUP_CUTOFF", safety::reasonName(safety::evaluate(in)));
  in.dalyGroups[2].clear();  // stale DALY data is never used
  TEST_ASSERT_NULL(safety::reasonName(safety::evaluate(in)));
}

void test_failsafe_heatsink_at_limit_and_missing_probe() {
  safety::Inputs in = normal();
  in.heatsinkC.set(kLoadCutHeatsinkC);  // inclusive: T3 >= 85 cuts
  TEST_ASSERT_EQUAL_STRING("HEATSINK_CRITICAL", safety::reasonName(safety::evaluate(in)));
  in.heatsinkC.clear();
  in.heatsinkMissingMs = kLoadCutHeatsinkMissingMs - 1;
  TEST_ASSERT_NULL(safety::reasonName(safety::evaluate(in)));
  in.heatsinkMissingMs = kLoadCutHeatsinkMissingMs;
  TEST_ASSERT_EQUAL_STRING("HEATSINK_PROBE_MISSING", safety::reasonName(safety::evaluate(in)));
}

void test_failsafe_heartbeat_and_fault_priority() {
  safety::Inputs in = normal();
  in.heartbeatLost = true;
  TEST_ASSERT_EQUAL_STRING("HEARTBEAT_TIMEOUT", safety::reasonName(safety::evaluate(in)));
  in.inaPackVoltage.set(9.5f);  // a fault names the cause even when the cut-off is also reached
  TEST_ASSERT_EQUAL_STRING("HEARTBEAT_TIMEOUT", safety::reasonName(safety::evaluate(in)));
  in.heartbeatLost = false;
  in.criticalAlarmExceptUnderVoltage = true;
  TEST_ASSERT_EQUAL_STRING("CRITICAL_ALARM", safety::reasonName(safety::evaluate(in)));
  TEST_ASSERT_FALSE(safety::isCutoff(safety::CutReason::kCriticalAlarm));
}

void test_ina226_calibration_from_shunt() {
  const bringup::Ina226Calibration r002 = bringup::ina226Calibration(0.002f);
  TEST_ASSERT_TRUE(r002.valid);
  TEST_ASSERT_FLOAT_WITHIN(1e-3, 40.96f, r002.fullScaleA);
  TEST_ASSERT_FLOAT_WITHIN(1e-4, kIna226MaxExpectedCurrentA, r002.rangeA);  // 20 A, below FS
  TEST_ASSERT_FALSE(r002.belowRequired);
  // Datasheet: CAL = 0.00512 / (Current_LSB x R_shunt), Current_LSB = range / 2^15
  TEST_ASSERT_UINT16_WITHIN(1, 4194, r002.calRegister);

  const bringup::Ina226Calibration r100 = bringup::ina226Calibration(0.1f);  // common breakout
  TEST_ASSERT_FLOAT_WITHIN(1e-3, 0.8192f, r100.fullScaleA);
  TEST_ASSERT_TRUE(r100.belowRequired);
  TEST_ASSERT_TRUE(r100.rangeA < r100.fullScaleA);

  const bringup::Ina226Calibration r010 = bringup::ina226Calibration(0.01f);
  TEST_ASSERT_FALSE(r010.belowRequired);  // 8.19 A full scale
  TEST_ASSERT_FALSE(bringup::ina226Calibration(0.0f).valid);
}

void test_acs758_zero_calibration() {
  float v[8] = {2.51f, 2.52f, 2.50f, 2.51f, 2.52f, 2.51f, 2.50f, 2.51f};
  OptionalFloat ina;
  ina.set(0.02f);
  bringup::AcsZeroResult r = bringup::acs758Zero(v, 8, ina);
  TEST_ASSERT_EQUAL_STRING("CALIBRATED", bringup::zeroStatusName(r.status));
  TEST_ASSERT_FLOAT_WITHIN(1e-3, 2.51f, r.zeroV);

  ina.set(2.0f);  // a charger is connected: zero is unknown, keep the nominal one
  r = bringup::acs758Zero(v, 8, ina);
  TEST_ASSERT_EQUAL_STRING("SKIPPED_CURRENT_FLOWING", bringup::zeroStatusName(r.status));
  TEST_ASSERT_FLOAT_WITHIN(1e-6, kAcs758ZeroOffsetV, r.zeroV);

  r = bringup::acs758Zero(v, 8, OptionalFloat());
  TEST_ASSERT_EQUAL_STRING("SKIPPED_NO_INA226", bringup::zeroStatusName(r.status));

  ina.set(0.0f);
  float far[4] = {1.65f, 1.65f, 1.66f, 1.65f};  // e.g. powered from 3.3 V, not 5 V
  r = bringup::acs758Zero(far, 4, ina);
  TEST_ASSERT_EQUAL_STRING("REJECTED_OUT_OF_RANGE", bringup::zeroStatusName(r.status));
  float noisy[4] = {2.40f, 2.60f, 2.45f, 2.55f};
  r = bringup::acs758Zero(noisy, 4, ina);
  TEST_ASSERT_EQUAL_STRING("REJECTED_NOISY", bringup::zeroStatusName(r.status));
  TEST_ASSERT_EQUAL_STRING("NO_SAMPLES", bringup::zeroStatusName(bringup::acs758Zero(nullptr, 0, ina).status));
}

void test_probe_roles_pinned_and_discovery() {
  const uint8_t a[8] = {0x28, 1, 1, 1, 1, 1, 1, 0xA1};
  const uint8_t b[8] = {0x28, 2, 2, 2, 2, 2, 2, 0xB2};
  const uint8_t c[8] = {0x28, 3, 3, 3, 3, 3, 3, 0xC3};
  uint8_t configured[kTempProbeCount][8] = {};
  memcpy(configured[2], b, 8);  // T3 (heatsink) pinned to probe b
  uint8_t found[3][8];
  memcpy(found[0], a, 8);
  memcpy(found[1], b, 8);
  memcpy(found[2], c, 8);

  bringup::RoleAssignment r = bringup::assignRoles(configured, found, 3, true);
  TEST_ASSERT_EQUAL_STRING("PINNED", bringup::roleSourceName(r.source[2]));
  TEST_ASSERT_EQUAL_UINT8_ARRAY(b, r.rom[2], 8);
  TEST_ASSERT_EQUAL_UINT8_ARRAY(a, r.rom[0], 8);  // T1 = first unpinned found
  TEST_ASSERT_EQUAL_UINT8_ARRAY(c, r.rom[1], 8);  // T2 = next; b is never reused
  TEST_ASSERT_EQUAL_STRING("MISSING", bringup::roleSourceName(r.source[3]));

  r = bringup::assignRoles(configured, found, 3, false);  // production: pinned only
  TEST_ASSERT_EQUAL_STRING("MISSING", bringup::roleSourceName(r.source[0]));
  TEST_ASSERT_TRUE(r.present[2]);

  uint8_t onlyA[1][8];
  memcpy(onlyA[0], a, 8);
  r = bringup::assignRoles(configured, onlyA, 1, false);  // pinned probe absent from the bus
  TEST_ASSERT_EQUAL_STRING("PINNED", bringup::roleSourceName(r.source[2]));
  TEST_ASSERT_FALSE(r.present[2]);

  char text[17];
  bringup::formatRom(a, text);
  TEST_ASSERT_EQUAL_STRING("28010101010101A1", text);
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_failsafe_none_in_normal_discharge);
  RUN_TEST(test_failsafe_pack_cutoff_uses_ina_then_daly);
  RUN_TEST(test_failsafe_group_cutoff_from_daly);
  RUN_TEST(test_failsafe_heatsink_at_limit_and_missing_probe);
  RUN_TEST(test_failsafe_heartbeat_and_fault_priority);
  RUN_TEST(test_ina226_calibration_from_shunt);
  RUN_TEST(test_acs758_zero_calibration);
  RUN_TEST(test_probe_roles_pinned_and_discovery);
  return UNITY_END();
}

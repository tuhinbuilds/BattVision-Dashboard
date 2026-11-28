#include "bringup.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

namespace bringup {

using namespace bv_config;

Ina226Calibration ina226Calibration(float shuntOhms, float shuntFullScaleV, float maxExpectedA,
                                    float minRequiredA) {
  Ina226Calibration c;
  c.shuntOhms = shuntOhms;
  if (!(shuntOhms > 0.0f) || !isfinite(shuntOhms)) return c;
  c.valid = true;
  c.fullScaleA = shuntFullScaleV / shuntOhms;
  c.rangeA = maxExpectedA;
  const float limit = 0.98f * c.fullScaleA;
  if (c.rangeA > limit) c.rangeA = limit;
  c.currentLsbA = c.rangeA / 32768.0f;
  float cal = 0.00512f / (c.currentLsbA * shuntOhms);
  if (cal > 32767.0f) cal = 32767.0f;
  c.calRegister = static_cast<uint16_t>(cal);
  c.belowRequired = c.fullScaleA < minRequiredA;
  return c;
}

const char* zeroStatusName(ZeroStatus s) {
  switch (s) {
    case ZeroStatus::kCalibrated: return "CALIBRATED";
    case ZeroStatus::kSkippedNoIna: return "SKIPPED_NO_INA226";
    case ZeroStatus::kSkippedCurrentFlowing: return "SKIPPED_CURRENT_FLOWING";
    case ZeroStatus::kRejectedOutOfRange: return "REJECTED_OUT_OF_RANGE";
    case ZeroStatus::kRejectedNoisy: return "REJECTED_NOISY";
    case ZeroStatus::kNoSamples:
    default: return "NO_SAMPLES";
  }
}

AcsZeroResult acs758Zero(const float* sensorV, int n, const OptionalFloat& inaCurrentA, float nominalZeroV,
                         float toleranceV, float maxSpreadV, float maxInaCurrentA) {
  AcsZeroResult r;
  r.zeroV = nominalZeroV;
  r.inaCurrentA = inaCurrentA;
  if (sensorV == nullptr || n <= 0) return r;
  float sum = 0.0f, lo = sensorV[0], hi = sensorV[0];
  for (int i = 0; i < n; ++i) {
    sum += sensorV[i];
    if (sensorV[i] < lo) lo = sensorV[i];
    if (sensorV[i] > hi) hi = sensorV[i];
  }
  r.samples = n;
  r.meanV = sum / static_cast<float>(n);
  r.spreadV = hi - lo;
  if (!inaCurrentA.valid) {
    r.status = ZeroStatus::kSkippedNoIna;
  } else if (fabsf(inaCurrentA.value) > maxInaCurrentA) {
    r.status = ZeroStatus::kSkippedCurrentFlowing;
  } else if (fabsf(r.meanV - nominalZeroV) > toleranceV) {
    r.status = ZeroStatus::kRejectedOutOfRange;
  } else if (r.spreadV > maxSpreadV) {
    r.status = ZeroStatus::kRejectedNoisy;
  } else {
    r.status = ZeroStatus::kCalibrated;
    r.zeroV = r.meanV;
  }
  return r;
}

const char* roleSourceName(RoleSource s) {
  switch (s) {
    case RoleSource::kPinned: return "PINNED";
    case RoleSource::kDiscovery: return "DISCOVERY_ORDER";
    case RoleSource::kMissing:
    default: return "MISSING";
  }
}

bool romIsZero(const uint8_t rom[8]) {
  for (int i = 0; i < 8; ++i) {
    if (rom[i] != 0) return false;
  }
  return true;
}

RoleAssignment assignRoles(const uint8_t configured[][8], const uint8_t found[][8], int foundCount,
                           bool allowDiscovery) {
  RoleAssignment a;
  bool used[32] = {false};
  if (foundCount > 32) foundCount = 32;
  // Pinned roles first; a found ROM that is pinned to any role is never reused.
  for (int role = 0; role < kTempProbeCount; ++role) {
    if (romIsZero(configured[role])) continue;
    memcpy(a.rom[role], configured[role], 8);
    a.source[role] = RoleSource::kPinned;
    for (int i = 0; i < foundCount; ++i) {
      if (memcmp(found[i], configured[role], 8) == 0) {
        a.present[role] = true;
        used[i] = true;
      }
    }
  }
  if (!allowDiscovery) return a;
  for (int i = 0; i < foundCount; ++i) {
    bool pinnedElsewhere = false;
    for (int role = 0; role < kTempProbeCount; ++role) {
      if (!romIsZero(configured[role]) && memcmp(found[i], configured[role], 8) == 0) pinnedElsewhere = true;
    }
    if (pinnedElsewhere) used[i] = true;
  }
  int next = 0;
  for (int role = 0; role < kTempProbeCount; ++role) {
    if (a.source[role] != RoleSource::kMissing) continue;
    while (next < foundCount && used[next]) ++next;
    if (next >= foundCount) break;
    memcpy(a.rom[role], found[next], 8);
    a.source[role] = RoleSource::kDiscovery;
    a.present[role] = true;
    used[next++] = true;
  }
  return a;
}

void formatRom(const uint8_t rom[8], char out[17]) {
  for (int i = 0; i < 8; ++i) snprintf(out + 2 * i, 3, "%02X", rom[i]);
  out[16] = '\0';
}

}  // namespace bringup

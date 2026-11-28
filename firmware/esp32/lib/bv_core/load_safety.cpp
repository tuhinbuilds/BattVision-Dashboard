#include "load_safety.h"

namespace safety {

CutReason evaluate(const Inputs& in, const Limits& limits) {
  // Faults first (they name the real cause even if a cut-off is reached at the same moment).
  if (in.heatsinkC.valid && in.heatsinkC.value >= limits.heatsinkCutC) return CutReason::kHeatsinkCritical;
  if (in.criticalAlarmExceptUnderVoltage) return CutReason::kCriticalAlarm;
  if (in.heartbeatLost) return CutReason::kHeartbeatTimeout;
  if (limits.cutOnHeatsinkMissing && !in.heatsinkC.valid && in.heatsinkMissingMs >= limits.heatsinkMissingMs) {
    return CutReason::kHeatsinkProbeMissing;
  }
  for (int g = 0; g < bv_config::kSeriesCount; ++g) {
    if (in.dalyGroups[g].valid && in.dalyGroups[g].value < limits.groupCutoffV) return CutReason::kGroupCutoff;
  }
  const OptionalFloat& pack = in.inaPackVoltage.valid ? in.inaPackVoltage : in.dalyPackVoltage;
  if (pack.valid && pack.value < limits.packCutoffV) return CutReason::kPackCutoff;
  return CutReason::kNone;
}

const char* reasonName(CutReason reason) {
  switch (reason) {
    case CutReason::kHeatsinkCritical: return "HEATSINK_CRITICAL";
    case CutReason::kCriticalAlarm: return "CRITICAL_ALARM";
    case CutReason::kHeartbeatTimeout: return "HEARTBEAT_TIMEOUT";
    case CutReason::kHeatsinkProbeMissing: return "HEATSINK_PROBE_MISSING";
    case CutReason::kGroupCutoff: return "GROUP_CUTOFF";
    case CutReason::kPackCutoff: return "PACK_CUTOFF";
    case CutReason::kNone:
    default: return nullptr;
  }
}

bool isCutoff(CutReason reason) {
  return reason == CutReason::kGroupCutoff || reason == CutReason::kPackCutoff;
}

}  // namespace safety

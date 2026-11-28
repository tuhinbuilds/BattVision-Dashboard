#include "commands.h"

#include <Arduino.h>
#include <stdio.h>
#include <string.h>

#include "board_config.h"

namespace control {
namespace {

using namespace bv_config;

char gLine[kCommandLineMax + 1];
size_t gLineLen = 0;
bool gLineOverflow = false;

bool gLoadOn = false;
char gLoadId[kLoadIdMaxLen + 1] = "";

bool gHeartbeatSeen = false;
uint32_t gLastHeartbeatMs = 0;
uint32_t gLoadOnSinceMs = 0;
bool gStatusRequested = false;

void driveLoadGate(bool on) {
  digitalWrite(kLoadMosfetPin, (on == kLoadGateActiveHigh) ? HIGH : LOW);
}

// id may be nullptr; reason may be nullptr. Every string passed here is a fixed token or an id
// that passed isValidId(), so no JSON escaping is needed.
void printAck(const char* cmd, const char* id, bool ok, const char* reason) {
  char buf[48 + kLoadIdMaxLen + 48];
  int n = snprintf(buf, sizeof(buf), "{\"type\":\"ack\",\"cmd\":\"%s\"", cmd);
  if (id != nullptr && n > 0 && n < (int)sizeof(buf)) {
    n += snprintf(buf + n, sizeof(buf) - n, ",\"id\":\"%s\"", id);
  }
  if (n > 0 && n < (int)sizeof(buf)) {
    n += snprintf(buf + n, sizeof(buf) - n, ",\"ok\":%s", ok ? "true" : "false");
  }
  if (reason != nullptr && n > 0 && n < (int)sizeof(buf)) {
    n += snprintf(buf + n, sizeof(buf) - n, ",\"reason\":\"%s\"", reason);
  }
  if (n > 0 && n < (int)sizeof(buf) - 1) {
    buf[n++] = '}';
    buf[n] = '\0';
    Serial.println(buf);
  }
}

void printForcedOff(const char* id, const char* reason, bool cutoff) {
  char buf[80 + kLoadIdMaxLen + 32];
  const int n = snprintf(buf, sizeof(buf),
                         "{\"type\":\"event\",\"event\":\"LOAD_FORCED_OFF\",\"id\":\"%s\","
                         "\"reason\":\"%s\",\"cutoff\":%s}",
                         id, reason, cutoff ? "true" : "false");
  if (n > 0 && n < (int)sizeof(buf)) Serial.println(buf);
}

void switchOff() {
  gLoadOn = false;
  gLoadId[0] = '\0';
  driveLoadGate(false);
}

void forceOff(safety::CutReason reason) {
  if (!gLoadOn) return;
  char id[kLoadIdMaxLen + 1];
  strncpy(id, gLoadId, sizeof(id));
  id[kLoadIdMaxLen] = '\0';
  switchOff();
  printForcedOff(id, safety::reasonName(reason), safety::isCutoff(reason));
}

// Would a failsafe cut the load right after switching it on? (T3 missing counts at once.)
safety::CutReason refusalReason(uint32_t nowMs, safety::Inputs in) {
  in.heartbeatLost = heartbeatLost(nowMs);
  in.heatsinkMissingMs = in.heatsinkC.valid ? 0 : kLoadCutHeatsinkMissingMs;
  return safety::evaluate(in);
}

bool isValidId(const char* id) {
  const size_t len = strlen(id);
  if (len == 0 || len > (size_t)kLoadIdMaxLen) return false;
  for (size_t i = 0; i < len; ++i) {
    const char c = id[i];
    const bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
                    c == '.' || c == '_' || c == ':' || c == '-';
    if (!ok) return false;
  }
  return true;
}

char* trim(char* s) {
  while (*s == ' ' || *s == '\t') ++s;
  size_t len = strlen(s);
  while (len > 0 && (s[len - 1] == ' ' || s[len - 1] == '\t')) s[--len] = '\0';
  return s;
}

void handleLine(char* raw, uint32_t nowMs, const safety::Inputs& in) {
  char* line = trim(raw);
  if (*line == '\0') return;

  if (strcmp(line, "HB") == 0) {
    gHeartbeatSeen = true;
    gLastHeartbeatMs = nowMs;
    return;  // no ack: keeps the link quiet (every 2 s)
  }

  if (strcmp(line, "STATUS") == 0) {
    gStatusRequested = true;  // main.cpp sends the status line
    return;
  }

  if (strcmp(line, "LOAD OFF") == 0) {
    switchOff();
    printAck("LOAD_OFF", nullptr, true, nullptr);
    return;
  }

  if (strncmp(line, "LOAD ON", 7) == 0 && (line[7] == '\0' || line[7] == ' ')) {
    char* id = trim(line + 7);
    if (*id == '\0') {
      printAck("LOAD_ON", nullptr, false, "MISSING_ID");
    } else if (!isValidId(id)) {
      printAck("LOAD_ON", nullptr, false, "INVALID_ID");  // never echo an unvalidated id
    } else if (heartbeatLost(nowMs)) {
      printAck("LOAD_ON", id, false, "NO_HEARTBEAT");
    } else if (refusalReason(nowMs, in) != safety::CutReason::kNone) {
      printAck("LOAD_ON", id, false, safety::reasonName(refusalReason(nowMs, in)));
    } else {
      strncpy(gLoadId, id, sizeof(gLoadId));
      gLoadId[kLoadIdMaxLen] = '\0';
      gLoadOn = true;
      gLoadOnSinceMs = nowMs;
      driveLoadGate(true);
      printAck("LOAD_ON", gLoadId, true, nullptr);
    }
    return;
  }

  printAck("UNKNOWN", nullptr, false, "UNKNOWN_COMMAND");
}

}  // namespace

void begin() {
  // Drive the gate LOW before switching the pin to output, so it never glitches ON.
  digitalWrite(kLoadMosfetPin, kLoadGateActiveHigh ? LOW : HIGH);
  pinMode(kLoadMosfetPin, OUTPUT);
  switchOff();
}

void pollSerial(uint32_t nowMs, const safety::Inputs& in) {
  int budget = 128;  // bound the time spent per loop
  while (budget-- > 0 && Serial.available() > 0) {
    const int c = Serial.read();
    if (c < 0) break;
    if (c == '\n' || c == '\r') {
      if (gLineOverflow) {
        printAck("UNKNOWN", nullptr, false, "LINE_TOO_LONG");
      } else if (gLineLen > 0) {
        gLine[gLineLen] = '\0';
        handleLine(gLine, nowMs, in);
      }
      gLineLen = 0;
      gLineOverflow = false;
      continue;
    }
    if (gLineLen < (size_t)kCommandLineMax) {
      gLine[gLineLen++] = static_cast<char>(c);
    } else {
      gLineOverflow = true;  // drop the rest of this line
    }
  }
}

void enforceSafety(uint32_t nowMs, const safety::Inputs& in) {
  if (!gLoadOn) return;
  safety::Inputs now = in;
  now.heartbeatLost = heartbeatLost(nowMs);
  const safety::CutReason why = safety::evaluate(now);
  if (why != safety::CutReason::kNone) forceOff(why);
}

bool loadOn() { return gLoadOn; }

uint32_t loadOnSinceMs() { return gLoadOnSinceMs; }

bool takeStatusRequest() {
  const bool requested = gStatusRequested;
  gStatusRequested = false;
  return requested;
}

bool heartbeatLost(uint32_t nowMs) {
  return !gHeartbeatSeen || (uint32_t)(nowMs - gLastHeartbeatMs) >= kPiHeartbeatTimeoutMs;
}

}  // namespace control

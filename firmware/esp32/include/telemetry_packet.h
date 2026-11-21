#pragma once
/**
 * Optional value types used by the v1.1 telemetry packet.
 * Missing or invalid readings MUST be serialized as JSON null, NEVER as 0.
 */
#include <stdint.h>
#include <cmath>

struct OptionalFloat {
  bool valid = false;
  float value = 0.0f;

  // NaN / Inf are never valid.
  void set(float v) {
    if (std::isfinite(v)) {
      valid = true;
      value = v;
    } else {
      clear();
    }
  }

  void clear() {
    valid = false;
    value = 0.0f;
  }
};

struct OptionalBool {
  bool valid = false;
  bool value = false;

  void set(bool v) {
    valid = true;
    value = v;
  }
  void clear() { valid = false; }
};

struct OptionalInt {
  bool valid = false;
  int32_t value = 0;

  void set(int32_t v) {
    valid = true;
    value = v;
  }
  void clear() { valid = false; }
};

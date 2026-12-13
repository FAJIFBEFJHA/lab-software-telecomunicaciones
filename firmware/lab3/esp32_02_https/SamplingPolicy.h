#pragma once

namespace lab3 {
// El contrato de JSON v1 admite enteros representables exactamente como double.
constexpr bool acceptUpdate(unsigned long long current, double version, double interval) {
  return version > current && version <= 9007199254740991ULL
      && version == static_cast<unsigned long long>(version)
      && interval >= 1000 && interval <= 60000 && interval == static_cast<unsigned>(interval);
}

constexpr bool sampleDue(unsigned now, unsigned last, unsigned interval) {
  return static_cast<unsigned>(now - last) >= interval;
}
}

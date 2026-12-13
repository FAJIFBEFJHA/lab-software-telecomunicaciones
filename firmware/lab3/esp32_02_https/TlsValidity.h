#pragma once
#include <stdint.h>

namespace lab3 {
// Orden cronologico de los campos UTC de gmtime_r y del certificado X.509.
constexpr uint64_t utcStamp(int year, int month, int day, int hour, int minute, int second) {
  return year * 10000000000ULL + month * 100000000ULL + day * 1000000ULL
    + hour * 10000ULL + minute * 100ULL + second;
}

constexpr bool validAt(uint64_t now, uint64_t notBefore, uint64_t notAfter) {
  return now != 0 && notBefore <= now && now <= notAfter;
}
}

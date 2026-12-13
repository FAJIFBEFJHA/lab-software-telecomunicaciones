#pragma once
#include <stdint.h>
#ifndef LAB3_NODE
#define LAB3_NODE 2
#endif

#if LAB3_NODE == 2
constexpr char NODE_ID[] = "esp32-02";
constexpr char NODE_STORAGE[] = "e1-esp32-02";
#if __has_include("secrets_02.h")
#include "secrets_02.h"
#else
#include "secrets.example.h"
#endif
#elif LAB3_NODE == 3
constexpr char NODE_ID[] = "esp32-03";
constexpr char NODE_STORAGE[] = "e1-esp32-03";
#if __has_include("secrets_03.h")
#include "secrets_03.h"
#else
#include "secrets.example.h"
#endif
#else
#error "LAB3_NODE debe ser 2 o 3"
#endif

#ifndef LAB3_CONFIG_POLL_MS
#define LAB3_CONFIG_POLL_MS 2000U
#endif
static_assert(LAB3_CONFIG_POLL_MS > 0 && LAB3_CONFIG_POLL_MS <= 0x7fffffffU,
              "LAB3_CONFIG_POLL_MS debe ser un periodo positivo en milisegundos");
constexpr uint32_t CONFIG_POLL_MS = LAB3_CONFIG_POLL_MS;

namespace lab3 {
constexpr bool validDeviceToken(const char* token, unsigned remaining = 64) {
  return remaining == 0 ? *token == '\0'
    : ((*token >= '0' && *token <= '9') || (*token >= 'a' && *token <= 'f'))
      && validDeviceToken(token + 1, remaining - 1);
}
}

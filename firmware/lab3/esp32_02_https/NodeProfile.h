#pragma once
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

#include "../esp32_02_https/SamplingPolicy.h"
using lab3::acceptUpdate;
using lab3::sampleDue;
static_assert(acceptUpdate(0, 1, 2000), "aplicar version posterior");
static_assert(!acceptUpdate(1, 0, 5000) && !acceptUpdate(1, 1, 5000), "conservar version");
static_assert(!acceptUpdate(0, 1, 999) && !acceptUpdate(0, 1, 60001), "limites");
static_assert(acceptUpdate(0, 1, 1000) && acceptUpdate(0, 1, 60000), "extremos inclusivos");
static_assert(!acceptUpdate(0, 1.5, 2000) && !acceptUpdate(0, 1, 2000.5), "solo enteros");
static_assert(!acceptUpdate(0, 9007199254740992., 2000), "precision JSON");
static_assert(!sampleDue(4999, 0, 5000) && sampleDue(5000, 0, 5000), "periodo inicial");
static_assert(!sampleDue(6999, 5000, 2000) && sampleDue(7000, 5000, 2000), "periodo aplicado");
static_assert(sampleDue(999, 0xffffffffU - 1000, 2000), "vuelta del contador");

#include "../esp32_02_https/SamplingPolicy.h"
#include "../esp32_02_https/NodeProfile.h"
#include "../esp32_02_https/TlsValidity.h"
using lab3::acceptUpdate;
using lab3::sampleDue;
static_assert(acceptUpdate(0, 1, 2000), "aplicar version posterior");
static_assert(!acceptUpdate(1, 0, 5000) && !acceptUpdate(1, 1, 5000), "conservar version");
static_assert(!acceptUpdate(1, 1, 2000) && !acceptUpdate(1, 2, 0), "ignorar repeticion y cambios invalidos");
static_assert(!acceptUpdate(0, 1, 999) && !acceptUpdate(0, 1, 60001), "limites");
static_assert(acceptUpdate(0, 1, 1000) && acceptUpdate(0, 1, 60000), "extremos inclusivos");
static_assert(!acceptUpdate(0, 1.5, 2000) && !acceptUpdate(0, 1, 2000.5), "solo enteros");
static_assert(!acceptUpdate(0, 9007199254740992., 2000), "precision JSON");
static_assert(!sampleDue(4999, 0, 5000) && sampleDue(5000, 0, 5000), "periodo inicial");
static_assert(!sampleDue(6999, 5000, 2000) && sampleDue(7000, 5000, 2000), "periodo aplicado");
static_assert(sampleDue(999, 0xffffffffU - 1000, 2000), "vuelta del contador");

#define TEST_TOKEN_PART "0123abcd"
#define TEST_TOKEN_PREFIX TEST_TOKEN_PART TEST_TOKEN_PART TEST_TOKEN_PART TEST_TOKEN_PART \
                          TEST_TOKEN_PART TEST_TOKEN_PART TEST_TOKEN_PART
static_assert(lab3::validDeviceToken(TEST_TOKEN_PREFIX TEST_TOKEN_PART), "64 hex minusculas");
static_assert(!lab3::validDeviceToken(TEST_TOKEN_PREFIX) &&
              !lab3::validDeviceToken(TEST_TOKEN_PREFIX TEST_TOKEN_PART "f"), "longitud exacta");
static_assert(!lab3::validDeviceToken(TEST_TOKEN_PREFIX "0123abcD") &&
              !lab3::validDeviceToken(TEST_TOKEN_PREFIX "0123abcg"), "rechazar mayusculas y no hex");

constexpr auto from = lab3::utcStamp(2026, 12, 31, 23, 59, 59);
constexpr auto to = lab3::utcStamp(2027, 1, 1, 0, 0, 1);
static_assert(lab3::validAt(from, from, to) && lab3::validAt(to, from, to), "vigencia inclusiva");
static_assert(lab3::validAt(lab3::utcStamp(2027, 1, 1, 0, 0, 0), from, to), "cambio de anio UTC");
static_assert(!lab3::validAt(0, from, to) && !lab3::validAt(from - 1, from, to) &&
              !lab3::validAt(to + 1, from, to), "reloj invalido, fecha futura y caducidad");

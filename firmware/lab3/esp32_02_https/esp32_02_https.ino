#include <WiFi.h>

#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <cJSON.h>  // Componente JSON de ESP-IDF incluido en Arduino-ESP32 3.3.8.
#include <esp_mac.h>
#include <esp_system.h>
#include <esp_wifi.h>
#include <atomic>
#include <freertos/queue.h>
#include <mbedtls/x509_crt.h>
#include <time.h>
#include "SamplingPolicy.h"
#include "TelemetryState.h"
#include "NodeProfile.h"
#include "TlsValidity.h"

namespace {
Preferences prefs;
e1::State state;
bool halted = false;

constexpr time_t MIN_TLS_TIME = 1767225600;  // 2026-01-01; no usar reloj de 1970 para TLS.

// El callback corre en la tarea de eventos del core, no en communication().
// Solo copia datos no sensibles a una cola; nunca conecta, imprime ni toca NVS.
struct WifiNotice {
  arduino_event_id_t event;
  uint32_t at;
  uint32_t ip;
  uint16_t reason;
  uint8_t channel;
  uint8_t auth;
  uint8_t oldAuth;
};
QueueHandle_t wifiNotices = nullptr;
std::atomic<uint32_t> wifiDropped{0};

void onWifiEvent(arduino_event_id_t event, arduino_event_info_t info) {
  WifiNotice notice{};
  notice.event = event;
  notice.at = millis(); // Momento del evento, no del drenaje posterior a HTTP.
  switch (event) {
    case ARDUINO_EVENT_WIFI_STA_START:
    case ARDUINO_EVENT_WIFI_STA_STOP:
    case ARDUINO_EVENT_WIFI_STA_LOST_IP:
      break;
    case ARDUINO_EVENT_WIFI_STA_CONNECTED:
      notice.channel = info.wifi_sta_connected.channel;
      notice.auth = info.wifi_sta_connected.authmode;
      break;
    case ARDUINO_EVENT_WIFI_STA_GOT_IP:
      notice.ip = info.got_ip.ip_info.ip.addr;
      break;
    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
      notice.reason = info.wifi_sta_disconnected.reason;
      break;
    case ARDUINO_EVENT_WIFI_STA_AUTHMODE_CHANGE:
      notice.oldAuth = info.wifi_sta_authmode_change.old_mode;
      notice.auth = info.wifi_sta_authmode_change.new_mode;
      break;
    default:
      return;
  }
  if (xQueueSend(wifiNotices, &notice, 0) != pdTRUE)
    wifiDropped.fetch_add(1, std::memory_order_relaxed);
}

void wifiDiagnostics() {
  wifi_config_t config{};
  const esp_err_t result = esp_wifi_get_config(WIFI_IF_STA, &config);
  if (result == ESP_OK) {
    // Nunca imprimir SSID, password, BSSID ni el objeto config completo.
    Serial.printf("Wi-Fi config | auth_min=%u PMF_capaz=%u PMF_obligatorio=%u scan=%u canal_preferido=%u BSSID_fijado=%u\n",
                  static_cast<unsigned>(config.sta.threshold.authmode),
                  static_cast<unsigned>(config.sta.pmf_cfg.capable),
                  static_cast<unsigned>(config.sta.pmf_cfg.required),
                  static_cast<unsigned>(config.sta.scan_method),
                  static_cast<unsigned>(config.sta.channel),
                  static_cast<unsigned>(config.sta.bssid_set));
  } else {
    Serial.printf("Wi-Fi config | error=%s\n", esp_err_to_name(result));
  }
  memset(&config, 0, sizeof(config));
  wifi_ps_type_t powerSave;
  const esp_err_t psResult = esp_wifi_get_ps(&powerSave);
  if (psResult == ESP_OK) Serial.printf("Wi-Fi controlador | ahorro=%d autoReconnect=%u estado=%d\n",
      static_cast<int>(powerSave), WiFi.getAutoReconnect() ? 1U : 0U, WiFi.status());
}

void pollWifiEvents(bool& hasIP, uint32_t& offlineSince, uint32_t& watchdogAt) {
  const uint32_t dropped = wifiDropped.exchange(0, std::memory_order_relaxed);
  if (dropped) Serial.printf("Wi-Fi AVISO | eventos no registrados=%lu; verificar estado actual\n",
                             static_cast<unsigned long>(dropped));
  WifiNotice notice;
  while (xQueueReceive(wifiNotices, &notice, 0) == pdTRUE) {
    Serial.printf("Wi-Fi evento | arranque_ms=%lu | ", static_cast<unsigned long>(notice.at));
    switch (notice.event) {
      case ARDUINO_EVENT_WIFI_STA_START:
        Serial.println("STA_START: radio preparada");
        break;
      case ARDUINO_EVENT_WIFI_STA_CONNECTED:
        Serial.printf("AP conectado | canal=%u auth=%u; esperando IP\n", notice.channel, notice.auth);
        break;
      case ARDUINO_EVENT_WIFI_STA_GOT_IP:
        hasIP = notice.ip != 0;
        Serial.printf("GOT_IP | IP=%s | tiempo_hasta_IP_ms=%lu\n",
                      IPAddress(notice.ip).toString().c_str(), static_cast<unsigned long>(notice.at));
        break;
      case ARDUINO_EVENT_WIFI_STA_AUTHMODE_CHANGE:
        Serial.printf("AUTHMODE_CHANGE | anterior=%u nuevo=%u\n", notice.oldAuth, notice.auth);
        break;
      default:

        if (hasIP) offlineSince = watchdogAt = notice.at;
        hasIP = false;
        if (notice.event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
          Serial.printf("desconectado | Motivo: %u (%s) | reconexion exclusiva del core\n",
              notice.reason, WiFi.STA.disconnectReasonName(static_cast<wifi_err_reason_t>(notice.reason)));
          if (notice.reason == WIFI_REASON_AUTH_FAIL) {
            Serial.println("Wi-Fi AUTH_FAIL 202: el core 3.3.8 solo permite su reintento inicial; despues requiere diagnostico/RESET.");
            Serial.println("Comparar auth/PMF del AP y sketch funcional, ajustes del controlador y log del router; no implica por si solo password incorrecto.");
            wifiDiagnostics();
          }
        } else Serial.println("sin IP (LOST_IP/STA_STOP); no enviar telemetria");
        break;
    }
  }
}

void stop(const char* reason) {
  halted = true;
  Serial.printf("STOP: %s; pendiente conservado.\n", reason);
}

bool save(const e1::State& candidate) {
  if (prefs.putBytes("state", &candidate, sizeof(candidate)) != sizeof(candidate)) {
    stop("fallo NVS; no transmitir");
    return false;
  }
  state = candidate;
  return true;
}

bool load() {
  if (!prefs.begin(NODE_STORAGE, false)) return false;
  // No tratar un blob corrupto/incompatible como una instalacion nueva.
  if (!prefs.isKey("state")) {
    if (INITIAL_SEQUENCE > e1::MAX_SEQ) return false;
    return save(e1::initial(INITIAL_SEQUENCE));
  }
  return prefs.getBytesLength("state") == sizeof(state)
         && prefs.getBytes("state", &state, sizeof(state)) == sizeof(state) && e1::valid(state);
}

IPAddress manualServerIP;
uint64_t caNotBefore = 0;
uint64_t caNotAfter = UINT64_MAX;

uint64_t certificateTime(const mbedtls_x509_time& utc) {
  return lab3::utcStamp(utc.year, utc.mon, utc.day, utc.hour, utc.min, utc.sec);
}

bool loadCaValidity() {
  mbedtls_x509_crt ca;
  mbedtls_x509_crt_init(&ca);
  const int result = mbedtls_x509_crt_parse(&ca, reinterpret_cast<const unsigned char*>(TLS_ROOT_CA),
                                           strlen(TLS_ROOT_CA) + 1);
  const bool parsed = result == 0 && ca.version != 0;
  if (parsed) {
    for (const mbedtls_x509_crt* cert = &ca; cert; cert = cert->next) {
      const uint64_t notBefore = certificateTime(cert->valid_from);
      const uint64_t notAfter = certificateTime(cert->valid_to);
      if (notBefore > caNotBefore) caNotBefore = notBefore;
      if (notAfter < caNotAfter) caNotAfter = notAfter;
    }
  }
  mbedtls_x509_crt_free(&ca);
  return parsed && caNotBefore <= caNotAfter;
}

uint64_t currentUtc() {
  const time_t now = time(nullptr);
  struct tm utc{};
  if (now < MIN_TLS_TIME || !gmtime_r(&now, &utc) || utc.tm_year > 8099) return 0;
  return lab3::utcStamp(utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday, utc.tm_hour, utc.tm_min, utc.tm_sec);
}

// TCP usa la IP manual. Host, SNI y validacion TLS usan SERVER_TLS_NAME.
class DirectServerTlsClient : public WiFiClientSecure {
  IPAddress serverIP;
public:
  explicit DirectServerTlsClient(IPAddress address) : serverIP(address) {}
  using WiFiClientSecure::connect;
  int connect(const char* host, uint16_t port) override {
    return connect(host, port, 3000);
  }
  int connect(const char* host, uint16_t port, int32_t timeout) override {
    if (!host || strcmp(host, SERVER_TLS_NAME) || port != SERVER_TLS_PORT
        || static_cast<uint32_t>(serverIP) == 0
        || !_CA_cert || !_CA_cert[0] || _use_insecure) return 0;
    _timeout = timeout;  // La sobrecarga de seis argumentos utiliza este timeout.
    if (!WiFiClientSecure::connect(serverIP, port, SERVER_TLS_NAME, _CA_cert, nullptr, nullptr)) return 0;

    // El core 3.3.8 valida CA y nombre, pero su mbedTLS omite las fechas.
    // HTTPClient solo envia las cabeceras cuando connect() devuelve exito.
    const uint64_t now = currentUtc();
    const mbedtls_x509_crt* cert = getPeerCertificate();
    bool valid = cert && lab3::validAt(now, caNotBefore, caNotAfter);
    for (; valid && cert; cert = cert->next) {
      valid = lab3::validAt(now, certificateTime(cert->valid_from), certificateTime(cert->valid_to));
    }
    if (!valid) {
      Serial.println("HTTPS rechazado: revisar vigencia de la CA/cadena y hora SNTP.");
      WiFiClientSecure::stop();
      return 0;
    }
    return 1;
  }
};


bool configured() {
  if (!manualServerIP.fromString(SERVER_IP) || !static_cast<uint32_t>(manualServerIP)
      || !SERVER_TLS_NAME[0] || !SERVER_TLS_PORT) return false;
  if (!strcmp(WIFI_SSID, "REEMPLAZAR") || !strcmp(WIFI_PASSWORD, "REEMPLAZAR")
      || !lab3::validDeviceToken(DEVICE_TOKEN)) return false;
  return loadCaValidity();
}

// Acota tambien respuestas sin Content-Length o chunked; nunca imprime el cuerpo.
class AckBuffer : public Stream {
public:
  char bytes[2049]{};
  size_t used = 0;
  bool overflow = false;
  size_t write(uint8_t byte) override {
    if (used >= sizeof(bytes) - 1) {
      overflow = true;
      return 0;
    }
    bytes[used++] = static_cast<char>(byte);
    return 1;
  }
  int available() override {
    return 0;
  }
  int read() override {
    return -1;
  }
  int peek() override {
    return -1;
  }
  void flush() override {}
};

bool validAck(const AckBuffer& body) {
  if (memchr(body.bytes, 0, body.used)) return false;
  cJSON* ack = cJSON_ParseWithLengthOpts(body.bytes, body.used + 1, nullptr, true);
  if (!ack) return false;
  const cJSON* meta = cJSON_GetObjectItemCaseSensitive(ack, "meta");
  const cJSON* data = cJSON_GetObjectItemCaseSensitive(ack, "data");
  const cJSON* version = cJSON_GetObjectItemCaseSensitive(meta, "api_version");
  const cJSON* node = cJSON_GetObjectItemCaseSensitive(data, "node_id");
  const cJSON* seq = cJSON_GetObjectItemCaseSensitive(data, "seq");
  const bool accepted = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(ack, "ok"))
                        && cJSON_IsString(version) && !strcmp(version->valuestring, "v1")
                        && cJSON_IsString(node) && !strcmp(node->valuestring, NODE_ID)
                        && cJSON_IsNumber(seq) && seq->valuedouble == static_cast<double>(state.pendingSeq);
  cJSON_Delete(ack);
  return accepted;
}

e1::Outcome transmit(uint32_t& serverWait) {
  serverWait = 0;
  DirectServerTlsClient tls(manualServerIP);
  tls.setCACert(TLS_ROOT_CA);  // CA + hostname + vigencia. Nunca setInsecure().
  tls.setHandshakeTimeout(5);
  HTTPClient http;
  http.setConnectTimeout(3000);
  http.setTimeout(5000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  // No sustituir por una URL con IP: HTTPClient debe emitir Host: telemetry.lab.test:8443.
  const String url = String("https://") + SERVER_TLS_NAME + ":" + SERVER_TLS_PORT + "/api/v1/telemetry";
  if (!http.begin(tls, url)) return e1::Outcome::Retry;
  const char* responseHeaders[] = { "Retry-After" };
  http.collectHeaders(responseHeaders, 1);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Authorization", String("Bearer ") + DEVICE_TOKEN);
  const int code = http.POST(reinterpret_cast<uint8_t*>(state.body), strlen(state.body));
  if (code == 429 || code == 503) {
    const String after = http.header("Retry-After");
    // Forma delta-seconds; fechas HTTP no se interpretan. Limite operativo: una hora.
    bool digits = after.length() > 0 && after.length() <= 6;
    for (size_t i = 0; i < after.length(); ++i) digits = digits && isdigit(after[i]);
    if (digits) serverWait = static_cast<uint32_t>(min(after.toInt(), 3600L)) * 1000U;
  }
  bool ack = false;
  bool transportLost = code < 0;
  if (code == 200 || code == 201) {
    AckBuffer body;
    if (http.getSize() <= 2048) {
      const int received = http.writeToStream(&body);
      transportLost = received < 0 && !body.overflow;
      if (received >= 0 && !body.overflow) ack = validAck(body);
    }
  }
  Serial.printf("HTTP=%d seq=%llu ack=%u PIR=SIMULADO\n", code,
                static_cast<unsigned long long>(state.pendingSeq), ack ? 1U : 0U);
  http.end();
  if (transportLost) {

    Serial.println("HTTPS sin conectividad; se reintentara por HTTPS.");
  }
  return e1::classify(code, ack);
}

struct AppliedConfig {
  uint64_t version;
  uint32_t interval;
};
AppliedConfig applied{0, 5000};

bool restoreConfig() {
  if (!prefs.isKey("config")) return true;
  return prefs.getBytesLength("config") == sizeof(applied)
      && prefs.getBytes("config", &applied, sizeof(applied)) == sizeof(applied)
      && applied.version <= e1::MAX_SEQ && applied.interval >= 1000 && applied.interval <= 60000;
}

void pollConfig() {
  DirectServerTlsClient tls(manualServerIP);
  tls.setCACert(TLS_ROOT_CA);
  tls.setHandshakeTimeout(3);
  HTTPClient http;
  http.setConnectTimeout(1500);
  http.setTimeout(1500);
  const String url = String("https://") + SERVER_TLS_NAME + ":" + SERVER_TLS_PORT + "/api/v1/device/config";
  if (!http.begin(tls, url)) return;
  http.addHeader("Authorization", String("Bearer ") + DEVICE_TOKEN);
  AckBuffer body;
  bool received = http.GET() == 200 && http.getSize() <= 2048 && http.writeToStream(&body) >= 0 && !body.overflow;
  http.end();
  if (!received || memchr(body.bytes, 0, body.used)) return;
  cJSON* root = cJSON_ParseWithLengthOpts(body.bytes, body.used + 1, nullptr, true);
  if (!root) return;
  const auto field = cJSON_GetObjectItemCaseSensitive;
  const auto data = field(root, "data");
  const auto node = field(data, "node_id");
  const auto api = field(field(root, "meta"), "api_version");
  const auto version = field(data, "version");
  const auto interval = field(data, "interval_ms");
  if (cJSON_IsTrue(field(root, "ok")) && cJSON_IsString(node) && !strcmp(node->valuestring, NODE_ID)
      && cJSON_IsString(api) && !strcmp(api->valuestring, "v1")
      && cJSON_IsNumber(version) && cJSON_IsNumber(interval)
      && lab3::acceptUpdate(applied.version, version->valuedouble, interval->valuedouble)) {
    AppliedConfig next{static_cast<uint64_t>(version->valuedouble), static_cast<uint32_t>(interval->valuedouble)};
    if (prefs.putBytes("config", &next, sizeof(next)) == sizeof(next)) applied = next;
  }
  cJSON_Delete(root);
}
void communication(void*) {
  uint8_t factoryMac[6]{};
  static_assert(sizeof(EXPECTED_FACTORY_MAC) == sizeof(factoryMac), "La MAC esperada debe tener 6 bytes");
  if (esp_efuse_mac_get_default(factoryMac) != ESP_OK)
    stop("no se pudo leer la MAC de fabrica");
  else if (memcmp(factoryMac, EXPECTED_FACTORY_MAC, sizeof(factoryMac)) != 0)
    stop("MAC de fabrica distinta de la esperada para este perfil");
  if (!halted && !configured()) stop("revisar IP, nombre TLS, puerto, CA y credenciales del nodo");
  if (!halted && (!load() || !restoreConfig())) stop("NVS invalida/no disponible; no reinicializar automaticamente");
  uint32_t retryStart = 0, retryWait = 0, clockLog = millis() - 15000;
  uint32_t sampleStart = millis() - applied.interval;
  uint32_t configStart = millis() - CONFIG_POLL_MS;
  uint32_t offlineSince = millis(), wifiWatchdogAt = offlineSince;
  bool wifiHasIP = false, sntpStarted = false;
  unsigned attempt = 0;
  if (!halted) {
    wifiNotices = xQueueCreate(16, sizeof(WifiNotice));
    if (!wifiNotices || !WiFi.onEvent(onWifiEvent)) stop("no se pudo registrar eventos Wi-Fi");
    // Una sola autoridad: el core 3.3.8 reconecta tras sus eventos, no este bucle.
    // RAM para configuracion Wi-Fi; no borrar/restaurar NVS ni configuracion AP.
    WiFi.persistent(false);
    if (!halted && (!WiFi.mode(WIFI_STA) || !WiFi.setAutoReconnect(true))) stop("inicializacion Wi-Fi");
    if (!halted) {
      Serial.printf("Wi-Fi inicio intento | arranque_ms=%lu | begin unico; reconexion automatica del core\n",
                    static_cast<unsigned long>(millis()));
      const wl_status_t initialStatus = WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
      Serial.printf("Wi-Fi begin devuelto | estado=%d (no es confirmacion de IP)\n", initialStatus);
      wifiDiagnostics();
    }
  }
  for (;;) {
    if (!halted) {
      pollWifiEvents(wifiHasIP, offlineSince, wifiWatchdogAt);
      const uint32_t now = millis();
      // Comprobar tambien estado vivo: una desconexion puede ocurrir durante HTTP.
      const bool online = WiFi.status() == WL_CONNECTED && static_cast<uint32_t>(WiFi.localIP()) != 0;
      if (wifiHasIP && !online) {
        // Respaldo si se perdio un evento: nunca confiar solo en la cola para enviar.
        wifiHasIP = false;
        offlineSince = wifiWatchdogAt = now;
      }
      if (online) wifiHasIP = true;

      if (online && !sntpStarted) {
        configTime(0, 0, "pool.ntp.org", "time.nist.gov"); // Solo despues de Wi-Fi + IPv4 valida.
        sntpStarted = true;
        Serial.println("SNTP iniciado tras obtener IP; TLS sigue exigiendo hora valida.");
      }
      if (!online) {
        if (e1::elapsed(now, wifiWatchdogAt, 30000)) {
          Serial.printf("Wi-Fi AVISO sin IP | duracion_ms=%lu estado=%d; no reiniciar una negociacion en curso\n",
                        static_cast<unsigned long>(now - offlineSince), WiFi.status());
          wifiDiagnostics();
          wifiWatchdogAt = now;
        }
      } else if (time(nullptr) < MIN_TLS_TIME) {
        if (e1::elapsed(now, clockLog, 15000)) {
          Serial.println("Esperando hora SNTP para verificar vigencia TLS; no se envia el token.");
          clockLog = now;
        }
      } else if (e1::elapsed(now, configStart, CONFIG_POLL_MS)) {
        pollConfig();
        configStart = millis();
        // El siguiente ciclo vuelve a medir Wi-Fi, reloj y muestreo tras el GET.
      } else if (e1::elapsed(now, retryStart, retryWait)) {
        if (!state.body[0] && lab3::sampleDue(now, sampleStart, applied.interval)) {
          e1::State candidate = state;
          if (!e1::prepare(candidate, WiFi.RSSI(), NODE_ID, applied.version, applied.interval)) stop("secuencia agotada o muestra invalida");
          else if (save(candidate)) sampleStart = now;
        }
        if (!halted && state.body[0]) {
          uint32_t serverWait = 0;
          const auto result = transmit(serverWait);  // E/S sincrona acotada, aislada del loop principal.
          retryStart = millis();
          if (result == e1::Outcome::Accepted) {
            e1::State candidate = state;
            memset(candidate.body, 0, sizeof(candidate.body));
            if (save(candidate)) {
              attempt = 0;
              retryWait = 0;

            }
          } else if (result == e1::Outcome::Stop) {
            stop("HTTP permanente; revisar credencial/identidad/seq/contrato/TLS proxy");
          } else {
            const uint32_t base = e1::backoff(attempt);
            retryWait = base + esp_random() % 1001;  // 1..61 s, sin cambiar el payload.
            if (serverWait > retryWait) retryWait = serverWait;
            if (attempt < 6) ++attempt;
            Serial.printf("Reintento en %lu ms; mismo contenido.\n", static_cast<unsigned long>(retryWait));
          }
        }
      }
    }
    vTaskDelay(pdMS_TO_TICKS(20));  // Ceder CPU; ninguna espera activa ni delay().
  }
}
}  // namespace

void setup() {
  Serial.begin(115200);
  Serial.printf("%s: PIR SIMULADO, RSSI Wi-Fi REAL, HTTPS obligatorio.\n", NODE_ID);
  if (xTaskCreate(communication, "e1-https", 16384, nullptr, 1, nullptr) != pdPASS)
    Serial.println("STOP: no se pudo crear tarea HTTPS; no se transmitira.");
}

void loop() {
  vTaskDelay(portMAX_DELAY);
}

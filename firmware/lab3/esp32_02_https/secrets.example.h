#pragma once
// Copiar a secrets_02.h o secrets_03.h (ignorados). Nunca versionar valores reales.
constexpr char WIFI_SSID[] = "REEMPLAZAR";
constexpr char WIFI_PASSWORD[] = "REEMPLAZAR";
constexpr char SERVER_IP[] = "192.168.1.100";  // Ejemplo: IPv4 del servidor HTTPS.
constexpr char SERVER_TLS_NAME[] = "telemetry.lab.test";
constexpr uint16_t SERVER_TLS_PORT = 8443;
// Token hexadecimal de 64 caracteres perteneciente SOLO a este nodo.
constexpr char DEVICE_TOKEN[] = "REEMPLAZAR";
// CA publica de confianza, NO certificado/clave privada del servidor.
constexpr char TLS_ROOT_CA[] = R"PEM(REEMPLAZAR_POR_CA_PEM)PEM";
// Solo al estrenar NVS: elegir > MAX(seq) existente para este nodo.
constexpr uint64_t INITIAL_SEQUENCE = 0;
// Sustituir en el encabezado privado por los 6 bytes de la MAC eFuse del nodo.
constexpr uint8_t EXPECTED_FACTORY_MAC[6] = {};
// Opcional por perfil. Por defecto se consulta cada 2000 ms después de terminar el GET.
// #define LAB3_CONFIG_POLL_MS 2000U

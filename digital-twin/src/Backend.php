<?php
declare(strict_types=1);

namespace DigitalTwin;

use stdClass;

final class HttpError extends \RuntimeException
{
    public function __construct(public readonly int $status, public readonly string $codeName, string $message)
    {
        parent::__construct($message);
    }
}

final class Backend
{
    public function __construct(private array $config) {}

    public static function isNodeId(mixed $id): bool
    {
        return is_string($id) && preg_match('/\A[A-Za-z0-9_-]{1,64}\z/', $id) === 1;
    }

    public static function isInterval(mixed $interval): bool
    {
        return is_int($interval) && $interval >= 1000 && $interval <= 60000;
    }

    public function nodes(bool $operator): array
    {
        $data = $this->request('GET', '/api/v1/twin/nodes', $this->config['read_bearer'])->data;
        if (!is_array($data)) {
            self::invalid();
        }
        $nodes = [];
        $seen = [];
        foreach ($data as $node) {
            if (!$node instanceof stdClass || !self::isNodeId($node->node_id ?? null)
                || isset($seen[$node->node_id]) || !in_array($node->kind ?? null, ['physical', 'virtual'], true)) {
                self::invalid();
            }
            foreach (['value', 'seq', 'pir_simulated', 'received_at', 'reported'] as $field) {
                if (!property_exists($node, $field)) {
                    self::invalid();
                }
            }
            if (($node->value !== null && !in_array($node->value, [0, 1, 0.0, 1.0], true))
                || ($node->seq !== null && !self::safeInteger($node->seq))
                || ($node->pir_simulated !== null && !is_bool($node->pir_simulated))
                || ($node->received_at !== null && !self::isUtc($node->received_at))
                || ($node->seq === null && ($node->value !== null || $node->received_at !== null
                    || $node->pir_simulated !== null || $node->reported !== null))
                || ($node->seq !== null && ($node->value === null || $node->received_at === null))) {
                self::invalid();
            }
            $seen[$node->node_id] = true;
            $nodes[] = [
                'node_id' => $node->node_id,
                'kind' => $node->kind,
                'value' => $node->value,
                'seq' => $node->seq,
                'pir_simulated' => $node->pir_simulated,
                'received_at' => $node->received_at,
                'desired' => self::state($node->desired ?? null),
                'reported' => $node->reported === null ? null : self::state($node->reported),
                'can_control' => $operator && in_array($node->node_id, $this->config['control_nodes'], true),
            ];
        }
        return $nodes;
    }

    public function setInterval(string $node, int $interval): array
    {
        $path = '/api/v1/twin/nodes/' . rawurlencode($node) . '/config';
        $receipt = $this->request('PUT', $path, $this->config['control_bearer'], ['interval_ms' => $interval]);
        $data = $receipt->data;
        if (!$data instanceof stdClass || ($data->node_id ?? null) !== $node || ($data->interval_ms ?? null) !== $interval) {
            self::invalid();
        }
        $result = ['node_id' => $node] + self::state($data);
        $acceptedAt = $receipt->meta->accepted_at ?? null;
        if (self::isUtc($acceptedAt)) {
            $result['accepted_at'] = $acceptedAt;
        }
        return $result;
    }

    private function request(string $method, string $path, string $bearer, ?array $data = null): stdClass
    {
        $handle = curl_init($this->config['backend_origin'] . $path);
        $body = '';
        $tooLarge = false;
        $headers = ['Accept: application/json', 'Authorization: Bearer ' . $bearer];
        if ($data !== null) {
            $headers[] = 'Content-Type: application/json';
            curl_setopt($handle, CURLOPT_POSTFIELDS, json_encode($data, JSON_THROW_ON_ERROR));
        }
        curl_setopt_array($handle, [
            CURLOPT_CUSTOMREQUEST => $method, CURLOPT_HTTPHEADER => $headers, CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_PROXY => '', CURLOPT_SSL_VERIFYPEER => true, CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_CONNECTTIMEOUT_MS => min(1500, $this->config['backend_timeout_ms']),
            CURLOPT_TIMEOUT_MS => $this->config['backend_timeout_ms'],
            CURLOPT_WRITEFUNCTION => static function ($curl, string $chunk) use (&$body, &$tooLarge): int {
                if (strlen($body) + strlen($chunk) > 2 * 1024 * 1024) {
                    $tooLarge = true;
                    return 0;
                }
                $body .= $chunk;
                return strlen($chunk);
            },
        ]);
        $ok = curl_exec($handle);
        $status = curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        if ($tooLarge) {
            self::invalid();
        }
        if ($ok === false && curl_errno($handle) === CURLE_OPERATION_TIMEDOUT) {
            throw new HttpError(504, 'backend_timeout', 'El backend excedió el tiempo de espera.');
        }
        if ($ok === false || $status >= 500) {
            throw new HttpError(503, 'backend_unavailable', 'Backend no disponible.');
        }
        if ($status !== 200) {
            if ($method === 'GET' && in_array($status, [401, 403], true)) {
                throw new HttpError(502, 'backend_read_denied', 'El backend denegó la lectura.');
            }
            throw match ($status) {
                401, 403 => new HttpError(403, 'backend_control_denied', 'El backend denegó el control del nodo.'),
                404 => new HttpError(404, 'node_missing', 'El nodo ya no está disponible.'),
                409 => new HttpError(409, 'backend_conflict', 'El backend rechazó el cambio por conflicto.'),
                422 => new HttpError(422, 'backend_validation', 'El backend rechazó el intervalo.'),
                default => new HttpError(502, 'backend_invalid', 'Respuesta inválida del backend.'),
            };
        }
        try {
            $decoded = json_decode($body, false, 32, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            self::invalid();
        }
        if (!$decoded instanceof stdClass || ($decoded->ok ?? null) !== true
            || ($decoded->meta->api_version ?? null) !== 'v1' || !isset($decoded->data)) {
            self::invalid();
        }
        return $decoded;
    }

    private static function state(mixed $value): array
    {
        if (!$value instanceof stdClass || !self::safeInteger($value->version ?? null)
            || !self::isInterval($value->interval_ms ?? null)) {
            self::invalid();
        }
        return ['version' => $value->version, 'interval_ms' => $value->interval_ms];
    }

    private static function safeInteger(mixed $value): bool
    {
        return is_int($value) && $value >= 0 && $value <= 9007199254740991;
    }

    private static function isUtc(mixed $value): bool
    {
        return is_string($value)
            && preg_match('/\A(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?Z\z/', $value, $parts)
            && checkdate((int) $parts[2], (int) $parts[3], (int) $parts[1]);
    }

    private static function invalid(): never
    {
        throw new HttpError(502, 'backend_invalid', 'Respuesta inválida del backend.');
    }
}

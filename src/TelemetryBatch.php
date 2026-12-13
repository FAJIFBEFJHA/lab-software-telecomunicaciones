<?php
declare(strict_types=1);

namespace Lab2;

use PDO;
use stdClass;

final class TelemetryBatch
{
    public static function receive(PDO $pdo, array $device): array
    {
        $envelope = ApiInput::jsonBody(256 * 1024, $raw, 512);
        $messages = $envelope->messages ?? null;
        if (count(get_object_vars($envelope)) !== 1 || !is_array($messages)
            || count($messages) < 1 || count($messages) > 10) {
            ApiInput::invalid('messages', 'Se requiere una lista de 1 a 10 muestras.');
        }
        self::checkMessageSizes($raw);
        foreach ($messages as $message) {
            $node = $message instanceof stdClass ? ($message->node_id ?? null) : null;
            if (!ApiInput::isNodeId($node)) {
                ApiInput::invalid('messages', 'Cada muestra debe identificar un nodo valido.');
            }
            if ($node !== $device['node_id']) {
                throw new ApiException(403, 'identity_mismatch', 'El lote debe pertenecer al nodo autenticado.');
            }
        }

        $service = new TelemetryService($pdo);
        $results = [];
        foreach ($messages as $index => $message) {
            $seq = TelemetryService::sequence($message->seq ?? null);
            try {
                $result = $service->receive($message, $device['id'], $device['node_id'], 'http');
                $status = $result['created'] ? 201 : 200;
            } catch (ApiException $error) {
                $status = in_array($error->status, [409, 422, 503], true) ? $error->status : 500;
            } catch (\Throwable) {
                $status = 500;
            }
            $results[] = ['index' => $index, 'seq' => $seq, 'status' => $status];
        }
        return ['node_id' => $device['node_id'], 'results' => $results];
    }

    private static function checkMessageSizes(string $raw): void
    {
        // JSON was decoded already. Ignore punctuation inside strings and locate raw array entries.
        $depth = 0;
        $start = 0;
        $inString = false;
        for ($offset = 0, $length = strlen($raw); $offset < $length; ++$offset) {
            $token = $raw[$offset];
            if ($token === '"') {
                $inString = !$inString;
                continue;
            }
            if ($inString) {
                if ($token === '\\') {
                    ++$offset;
                }
                continue;
            }
            if ($depth === 1 && $token === ',') {
                ApiInput::invalid('messages', 'La envoltura solo admite un campo messages.');
            }
            if ($depth === 2 && ($token === ',' || $token === ']')) {
                if (strlen(trim(substr($raw, $start, $offset - $start), " \t\r\n")) > 16384) {
                    ApiInput::invalid('messages', 'Cada muestra admite un maximo de 16384 bytes.');
                }
                $start = $offset + 1;
            }
            if ($token === '[' || $token === '{') {
                ++$depth;
                if ($depth === 2) {
                    $start = $offset + 1;
                }
            } elseif ($token === ']' || $token === '}') {
                --$depth;
            }
        }
    }
}

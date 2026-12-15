<?php
declare(strict_types=1);

namespace Lab2;

use PDO;

final class TwinRepository
{
    public function __construct(private PDO $pdo) {}

    public static function validInterval(mixed $value): bool
    {
        return is_int($value) && $value >= 1000 && $value <= 60000;
    }

    public function configuration(int $deviceId): array
    {
        $query = $this->pdo->prepare('SELECT node_id, config_version, interval_ms FROM devices WHERE id = :id');
        $query->execute(['id' => $deviceId]);
        $node = $query->fetch();
        if (!$node) {
            throw new ApiException(404, 'not_found', 'Dispositivo inexistente.');
        }
        return ['node_id' => $node['node_id']] + self::desired($node);
    }

    public function putConfiguration(string $nodeId, int $interval): array
    {
        $this->pdo->beginTransaction();
        try {
            $lock = $this->pdo->prepare('SELECT id, config_version, interval_ms
                FROM devices WHERE node_id = :node_id FOR UPDATE');
            $lock->execute(['node_id' => $nodeId]);
            $node = $lock->fetch();
            if (!$node) {
                throw new ApiException(404, 'not_found', 'Dispositivo inexistente.');
            }
            $state = self::desired($node);
            if ($state['interval_ms'] !== $interval) {
                if ($state['version'] === TelemetryService::MAX_SAFE_INTEGER) {
                    throw new ApiException(409, 'version_exhausted', 'La version alcanzo el maximo seguro JSON.');
                }
                $state = ['version' => $state['version'] + 1, 'interval_ms' => $interval];
                $update = $this->pdo->prepare('UPDATE devices SET config_version = :version, interval_ms = :interval_ms
                    WHERE id = :id');
                $update->execute($state + ['id' => $node['id']]);
            }
            $this->pdo->commit();
            $acceptedAt = new \DateTimeImmutable('now', new \DateTimeZone('UTC'));
            return [['node_id' => $nodeId] + $state, $acceptedAt->format('Y-m-d\TH:i:s.u\Z')];
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    public function nodes(): array
    {
        $query = $this->pdo->query('SELECT d.node_id, d.kind, d.config_version, d.interval_ms,
                t.seq, t.value, t.received_at, t.extensions
            FROM devices d LEFT JOIN telemetry t ON t.id = (
                SELECT latest.id FROM telemetry latest WHERE latest.device_id = d.id ORDER BY latest.seq DESC LIMIT 1
            ) ORDER BY d.node_id');
        $nodes = [];
        foreach ($query as $row) {
            $extensions = $row['extensions'] === null ? null : json_decode($row['extensions'], false, 32, JSON_THROW_ON_ERROR);
            $version = $extensions->config_version ?? null;
            $interval = $extensions->interval_ms ?? null;
            $simulated = $extensions->pir_simulated ?? null;
            $nodes[] = [
                'node_id' => $row['node_id'],
                'kind' => $row['kind'],
                'value' => $row['value'] === null ? null : (float) $row['value'],
                'seq' => $row['seq'] === null ? null : (int) $row['seq'],
                'pir_simulated' => is_bool($simulated) ? $simulated : null,
                'received_at' => ManagementRepository::utc($row['received_at']),
                'desired' => self::desired($row),
                'reported' => TelemetryService::sequence($version) !== null && self::validInterval($interval)
                    ? ['version' => $version, 'interval_ms' => $interval] : null,
            ];
        }
        return $nodes;
    }

    private static function desired(array $row): array
    {
        return ['version' => (int) $row['config_version'], 'interval_ms' => (int) $row['interval_ms']];
    }
}

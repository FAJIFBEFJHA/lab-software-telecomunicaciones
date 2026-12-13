<?php
declare(strict_types=1);

namespace Lab2;

use PDO;
use PDOException;

final class DeviceRepository
{
    public function __construct(private PDO $pdo) {}

    public function authenticate(string $token): ?array
    {
        if (!preg_match('/\A[a-f0-9]{64}\z/', $token)) {
            return null;
        }
        // Random 256-bit tokens: SHA-256 is appropriate; no passwords here.
        $digest = 'sha256:' . hash('sha256', $token);
        $query = $this->pdo->prepare('SELECT id, node_id, token_hash FROM devices WHERE token_hash = :hash');
        $query->execute(['hash' => $digest]);
        $device = $query->fetch();
        if (!$device || !hash_equals($device['token_hash'], $digest)) {
            return null;
        }
        return ['id' => (int) $device['id'], 'node_id' => $device['node_id']];
    }

    public function seen(int $id): void
    {
        $query = $this->pdo->prepare('UPDATE devices SET last_seen = UTC_TIMESTAMP(6) WHERE id = :id');
        $query->execute(['id' => $id]);
    }

    public function findByNodeId(string $nodeId): ?array
    {
        $query = $this->pdo->prepare('SELECT id, node_id FROM devices WHERE node_id = :node_id');
        $query->execute(['node_id' => $nodeId]);
        $row = $query->fetch();
        return $row ? ['id' => (int) $row['id'], 'node_id' => $row['node_id']] : null;
    }

    public function register(string $nodeId, string $name, string $kind): array
    {
        $find = $this->pdo->prepare('SELECT name, kind FROM devices WHERE node_id = :node_id');
        $find->execute(['node_id' => $nodeId]);
        $existing = $find->fetch();
        $data = ['node_id' => $nodeId, 'name' => $name, 'kind' => $kind];
        if (!$existing) {
            $token = bin2hex(random_bytes(32));
            try {
                $insert = $this->pdo->prepare('INSERT INTO devices (node_id, name, kind, token_hash)
                    VALUES (:node_id, :name, :kind, :token_hash)');
                $insert->execute($data + ['token_hash' => 'sha256:' . hash('sha256', $token)]);
                return [201, $data + ['token' => $token]];
            } catch (PDOException $error) {
                if (($error->errorInfo[1] ?? null) !== 1062) {
                    throw $error;
                }
                $find->execute(['node_id' => $nodeId]);
                $existing = $find->fetch();
            }
        }
        if (!$existing || $existing['name'] !== $name || $existing['kind'] !== $kind) {
            throw new ApiException(409, 'device_conflict', 'La identidad ya existe con otros datos.');
        }
        return [200, $data];
    }

    public function lockForIngestion(int $id, string $nodeId): void
    {
        // Serialize ingestion per node; avoids duplicate-key lock upgrade deadlocks.
        $query = $this->pdo->prepare('SELECT id FROM devices WHERE id = :id AND node_id = :node_id FOR UPDATE');
        $query->execute(['id' => $id, 'node_id' => $nodeId]);
        if (!$query->fetch()) {
            throw new ApiException(403, 'identity_mismatch', 'Identidad autenticada no disponible.');
        }
    }
}

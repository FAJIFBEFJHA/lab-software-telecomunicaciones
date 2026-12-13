<?php
declare(strict_types=1);

namespace DigitalTwin;

function html(string $value): string
{
    return htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}
?>
<!doctype html>
<html lang="es">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Digital Twin · Lab 3</title>
    <link rel="stylesheet" href="/styles.css">
    <?php if ($role !== null): ?>
    <meta name="csrf-token" content="<?= html($csrf) ?>">
    <script type="module" src="/app.js"></script>
    <?php endif; ?>
</head>
<body>
    <header class="masthead">
        <div class="shell masthead-inner">
            <div class="brand"><span class="brand-mark" aria-hidden="true"></span><span>Digital Twin <small>LAB 3</small></span></div>
            <?php if ($role !== null): ?>
            <div class="session">
                <span><?= $role === 'operator' ? 'Operador' : 'Solo consulta' ?></span>
                <form action="/logout" method="post">
                    <input type="hidden" name="csrf" value="<?= html($csrf) ?>">
                    <button class="sign-out" type="submit">Cerrar sesión</button>
                </form>
            </div>
            <?php endif; ?>
        </div>
    </header>

    <?php if ($role === null): ?>
    <main class="shell login-layout">
        <section class="panel login" aria-labelledby="login-title">
            <h1 id="login-title">Acceso al panel</h1>
            <?php if ($pageError !== null): ?><p class="notice" data-tone="error" role="alert"><?= html($pageError) ?></p><?php endif; ?>
            <?php if ($csrf !== ''): ?>
            <form action="/login" method="post" class="login-form">
                <input type="hidden" name="csrf" value="<?= html($csrf) ?>">
                <label for="username">Usuario</label>
                <input id="username" name="username" maxlength="40" autocomplete="username" required autofocus>
                <label for="password">Contraseña</label>
                <input id="password" name="password" type="password" maxlength="72" autocomplete="current-password" required>
                <button class="primary" type="submit">Entrar</button>
            </form>
            <?php endif; ?>
        </section>
    </main>
    <?php else: ?>
    <main id="dashboard" class="shell dashboard" data-poll-ms="<?= $config['poll_ms'] ?>"
        data-stale-ms="<?= $config['stale_ms'] ?>" data-timeout-ms="<?= $config['backend_timeout_ms'] ?>">
        <section class="intro" aria-labelledby="dashboard-title">
            <div>
                <h1 id="dashboard-title">Supervisión de nodos</h1>
                <p class="intro-caption">Estado PIR y configuración de transmisión</p>
            </div>
            <div class="connection">
                <span id="connection-state" class="badge" data-tone="neutral" role="status">Consultando backend</span>
                <span id="last-read">Aún sin lectura válida</span>
            </div>
        </section>
        <?php if ($pageError !== null): ?><p class="notice" data-tone="error" role="alert"><?= html($pageError) ?></p><?php endif; ?>
        <p id="read-error" class="notice" data-tone="warning" role="status" hidden></p>
        <dl class="totals" aria-label="Cantidad de nodos">
            <div><dt>Nodos registrados</dt><dd id="count-total">—</dd></div>
            <div><dt>Físicos</dt><dd id="count-physical">—</dd></div>
            <div><dt>Virtuales</dt><dd id="count-virtual">—</dd></div>
        </dl>
        <div class="workspace">
            <section class="panel environment" aria-labelledby="map-title">
                <div class="panel-header">
                    <h2 id="map-title">Entorno 2D</h2>
                    <div class="legend" aria-label="Tipos de nodo">
                        <span><i class="node-symbol physical" aria-hidden="true"></i>Físico</span>
                        <span><i class="node-symbol virtual" aria-hidden="true"></i>Virtual</span>
                    </div>
                </div>
                <div class="map">
                    <div id="node-map" class="node-grid"></div>
                    <p id="map-message" class="map-message">Esperando la primera lectura del backend.</p>
                </div>
            </section>
            <section class="panel detail" aria-labelledby="detail-title">
                <div class="panel-header"><h2 id="detail-title">Detalle del nodo</h2></div>
                <p id="detail-empty" class="detail-empty">Elige un nodo en el entorno.</p>
                <div id="node-detail" class="detail-body" hidden>
                    <div class="detail-identity">
                        <div class="identity"><i id="detail-symbol" class="node-symbol" aria-hidden="true"></i><h3 id="detail-node"></h3></div>
                        <span id="detail-kind" class="badge" data-tone="neutral"></span>
                    </div>
                    <dl class="reading">
                        <div><dt>Último PIR</dt><dd id="detail-pir"></dd></div>
                        <div><dt>Procedencia</dt><dd id="detail-source"></dd></div>
                        <div><dt>Secuencia</dt><dd id="detail-seq" class="mono"></dd></div>
                        <div><dt>Antigüedad</dt><dd id="detail-age"></dd></div>
                        <div class="time-row"><dt>Recepción en MariaDB (UTC)</dt><dd id="detail-time" class="mono"></dd></div>
                    </dl>
                    <section class="configuration" aria-labelledby="config-title">
                        <div class="section-heading">
                            <h3 id="config-title">Configuración</h3>
                            <span id="detail-sync" class="badge"></span>
                        </div>
                        <dl class="versions">
                            <div><dt>Deseado</dt><dd id="desired-interval"></dd><dd id="desired-version" class="mono"></dd></div>
                            <div><dt>Reportado</dt><dd id="reported-interval"></dd><dd id="reported-version" class="mono"></dd></div>
                        </dl>
                    </section>
                    <form id="config-form" class="configuration" hidden>
                        <label for="interval">Nuevo intervalo (ms)</label>
                        <div class="control-row">
                            <input id="interval" name="interval_ms" type="number" min="1000" max="60000" step="1" required>
                            <button class="primary" type="submit">Guardar</button>
                        </div>
                        <p class="hint">Entero entre 1000 y 60000 ms</p>
                    </form>
                    <p id="read-only" class="hint configuration" hidden>Sin permiso de control para este nodo.</p>
                    <p id="control-message" class="notice" role="status" hidden></p>
                    <p id="convergence-time" class="measurement" hidden></p>
                </div>
            </section>
        </div>
    </main>
    <template id="node-template">
        <button type="button" class="node" aria-pressed="false">
            <span class="node-head"><i class="node-symbol" aria-hidden="true"></i><span class="node-kind"></span></span>
            <strong class="node-id"></strong>
            <span class="node-pir badge"></span>
            <span class="node-meta"><span class="node-seq mono"></span><span class="node-source"></span></span>
            <span class="node-footer"><span class="node-age"></span><span class="node-sync"></span></span>
        </button>
    </template>
    <?php endif; ?>
</body>
</html>

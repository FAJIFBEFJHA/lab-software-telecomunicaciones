[CmdletBinding()]
param(
    [string]$BaseSQLite,
    [string]$RegistroEdge,
    [string]$Simulador,
    [string]$OrdenesTwin,
    [string]$CapturaRed,
    [string]$Sesiones,
    [string]$OrigenNuGet,
    [ValidateSet('Vivo', 'Aislado')][string]$Modo = 'Vivo',
    [ValidateRange(1024, 65535)][int]$Puerto = 18743,
    [switch]$SinAbrir,
    [switch]$Detener
)

$ErrorActionPreference = 'Stop'
$origin = "http://127.0.0.1:$Puerto"
$instance = $null
try { $instance = Invoke-RestMethod "$origin/api/estado" -TimeoutSec 2 } catch { }

if ($Detener) {
    if ($instance -and $instance.monitorLab3) {
        Invoke-RestMethod "$origin/api/cerrar" -Method Post -Headers @{ Origin = $origin; 'X-Lab3-Monitor' = 'local' } | Out-Null
        Write-Output 'Monitor detenido.'
    } else {
        Write-Output 'El monitor no está activo en ese puerto.'
    }
    return
}

$modeValue = if ($Modo -eq 'Aislado') { 'isolated' } else { 'live' }
if ($instance) {
    if (!$instance.monitorLab3) { throw "El puerto $Puerto ya está ocupado." }
    if ($instance.mode -ne $modeValue -or $BaseSQLite -or $RegistroEdge -or $Sesiones -or $Simulador -or $OrdenesTwin -or $CapturaRed) {
        throw "Hay un monitor abierto en $origin. Detén esa instancia para cambiar las fuentes o el modo."
    }
    if (!$SinAbrir) { Start-Process $origin }
    Write-Output $origin
    return
}

if ($Modo -eq 'Aislado' -and (!$BaseSQLite -or !$RegistroEdge)) {
    throw 'En modo aislado indica la base y el registro de pruebas.'
}
if (!$Sesiones) {
    $folder = if ($Modo -eq 'Aislado') { 'pruebas' } else { 'sesiones' }
    $Sesiones = Join-Path $env:LOCALAPPDATA "Lab3Monitor\$folder"
}

$dotnet = (Get-Command dotnet.exe -ErrorAction Stop).Source
$project = Join-Path $PSScriptRoot 'Monitor\Lab3.Monitor.csproj'
$dll = Join-Path $PSScriptRoot 'Monitor\bin\Release\net10.0\Lab3.Monitor.dll'
$build = @('build', $project, '-c', 'Release', '--nologo', '-v:q')
if ($OrigenNuGet) {
    $source = (Resolve-Path -LiteralPath $OrigenNuGet).ProviderPath
    if (!(Test-Path -LiteralPath $source -PathType Container)) { throw 'Indica una carpeta que contenga el origen NuGet local.' }
    $build += @('--source', $source)
}
& $dotnet @build
if ($LASTEXITCODE -ne 0) { throw 'La compilación del monitor no terminó correctamente.' }

$databasePath = if ($BaseSQLite) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BaseSQLite) }
$logPath = if ($RegistroEdge) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($RegistroEdge) }
$settings = @{
    LAB3_MONITOR_MODE = $modeValue
    LAB3_MONITOR_PORT = "$Puerto"
    LAB3_MONITOR_DATABASE = $databasePath
    LAB3_MONITOR_LOG = $logPath
    LAB3_MONITOR_SIMULATOR = $Simulador
    LAB3_MONITOR_ORDERS = $OrdenesTwin
    LAB3_MONITOR_NETWORK = $CapturaRed
    LAB3_MONITOR_OUTPUT = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Sesiones)
}
$old = @{}
$settings.LAB3_MONITOR_OUTPUT = [System.IO.Directory]::CreateDirectory($settings.LAB3_MONITOR_OUTPUT).FullName
$startup = Join-Path $settings.LAB3_MONITOR_OUTPUT "monitor-$Puerto-inicio.log"
$startupError = Join-Path $settings.LAB3_MONITOR_OUTPUT "monitor-$Puerto-error.log"
try {
    foreach ($name in $settings.Keys) {
        $old[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $settings[$name], 'Process')
    }
    $startInfo = @{
        FilePath = $dotnet
        ArgumentList = ('"' + $dll + '"')
        WorkingDirectory = $PSScriptRoot
        WindowStyle = 'Hidden'
        RedirectStandardOutput = $startup
        RedirectStandardError = $startupError
        PassThru = $true
    }
    $process = Start-Process @startInfo
} finally {
    foreach ($name in $old.Keys) { [Environment]::SetEnvironmentVariable($name, $old[$name], 'Process') }
}
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    if ($process.HasExited) { throw "El monitor terminó al iniciar. Consulta $startupError." }
    try { $instance = Invoke-RestMethod "$origin/api/estado" -TimeoutSec 1 } catch { }
    if ($instance -and $instance.monitorLab3) {
        if (!$SinAbrir) { Start-Process $origin }
        Write-Output $origin
        return
    }
    Start-Sleep -Milliseconds 200
}
throw "El monitor no respondió en $origin. Consulta $startupError."

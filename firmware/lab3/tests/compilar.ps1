param(
    [string]$Board = "esp32:esp32:esp32",
    [string]$Cli = "arduino-cli"
)
$ErrorActionPreference = "Stop"
if (-not (Get-Command $Cli -ErrorAction SilentlyContinue)) {
    $Cli = Join-Path $env:ProgramFiles "Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe"
}
if (-not (Get-Command $Cli -ErrorAction SilentlyContinue)) {
    throw "Instale Arduino CLI o Arduino IDE y el paquete de placas ESP32."
}
$sketch = Join-Path $PSScriptRoot "../esp32_02_https"
$failed = @()
foreach ($profile in 2, 3) {
    Write-Host "Compilando esp32-0$profile para $Board"
    & $Cli compile --fqbn $Board --build-property "compiler.cpp.extra_flags=-DLAB3_NODE=$profile" $sketch
    if ($LASTEXITCODE -ne 0) { $failed += $profile }
}
if ($failed.Count) { throw "Falló la compilación de los perfiles: $($failed -join ', ')." }
Write-Host "Compilación correcta para ambos perfiles."

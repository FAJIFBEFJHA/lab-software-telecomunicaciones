[CmdletBinding()]
param([string]$Salida)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (!$Salida) {
    $stamp = [datetime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
    $Salida = Join-Path (Split-Path $repo) "Lab3-Evidencias\campana-$stamp"
}
$root = New-Item -Path $Salida -ItemType Directory -ErrorAction Stop
$live = Join-Path $root.FullName 'integral'
$isolated = Join-Path $root.FullName 'aislado'
$package = Join-Path $root.FullName 'entrega'
$python = (Get-Command python.exe -ErrorAction Stop).Source
$node = (Get-Command node.exe -ErrorAction Stop).Source

& $python -B (Join-Path $PSScriptRoot 'vivo.py') preintegrar --output $live
$liveExit = $LASTEXITCODE
& $node (Join-Path $PSScriptRoot 'campana.mjs') $isolated
$isolatedExit = $LASTEXITCODE
& $python -B (Join-Path $PSScriptRoot 'paquete.py') $live $isolated $isolated $package
$packageExit = $LASTEXITCODE
if ($liveExit -ne 0 -or $isolatedExit -ne 0 -or $packageExit -ne 0) { exit 1 }

@echo off
setlocal
set "EDGE_EXPERIMENT_ROOT=%~dp0.."
set "EDGE_EXPERIMENT_API=%EDGE_EXPERIMENT_ROOT%\Edge.Api\bin\Release\net10.0\Edge.Api.dll"
set "EDGE_EXPERIMENT_RUNNER=%EDGE_EXPERIMENT_ROOT%\Edge.Tests\bin\Release\net10.0\Edge.Tests.dll"
if not exist "%EDGE_EXPERIMENT_RUNNER%" (
    echo Compile Edge.Tests en Release antes de ejecutar la campana.
    exit /b 1
)
if "%~1"=="" (
    echo Uso: run.cmd DIRECTORIO_NUEVO
    exit /b 2
)
dotnet "%EDGE_EXPERIMENT_RUNNER%" --campaign "%EDGE_EXPERIMENT_API%" "%~f1"
exit /b %ERRORLEVEL%

param(
    [switch]$Offline,
    [switch]$Dev,
    [int]$BackendPort = 8000,
    [int]$FrontendPort = 5173,
    [int]$HealthTimeoutSec = 45
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot

if ($Offline) {
    $env:OFFLINE_MODE = "true"
}
$env:PYTHONUNBUFFERED = "1"

$PythonExe = Join-Path $RepoRoot ".venv\Scripts\python.exe"
if (-not (Test-Path $PythonExe)) {
    $PythonExe = "python"
}

$FrontendDir = Join-Path $RepoRoot "frontend"
if (-not (Test-Path (Join-Path $FrontendDir "node_modules"))) {
    throw "Missing frontend/node_modules. Run 'npm --prefix frontend install' first."
}

$BackendProc = $null
$FrontendProc = $null

function Stop-ProcessTree {
    param([System.Diagnostics.Process]$Proc)
    if ($null -ne $Proc -and -not $Proc.HasExited) {
        try {
            & taskkill /F /T /PID $Proc.Id 2>$null | Out-Null
        } catch {
            try { $Proc.Kill() } catch {}
        }
    }
}

try {
    $FrontendModeLabel = "preview (built)"
    $FrontendScriptCmd = "npm --prefix frontend run preview -- --host localhost --port $FrontendPort --strictPort"
    if ($Dev) {
        $FrontendModeLabel = "dev (StrictMode)"
        $FrontendScriptCmd = "npm --prefix frontend run dev -- --port $FrontendPort --strictPort"
    } else {
        Write-Host "Building TwinPilot frontend for preview mode ..." -ForegroundColor Cyan
        & cmd.exe /c "npm --prefix frontend run build"
        if ($LASTEXITCODE -ne 0) {
            throw "Frontend build failed with exit code $LASTEXITCODE."
        }
    }

    Write-Host "Starting TwinPilot backend on http://127.0.0.1:$BackendPort ..." -ForegroundColor Cyan
    $BackendProc = Start-Process -FilePath $PythonExe `
        -ArgumentList @("-m", "uvicorn", "backend.api.app:app", "--host", "127.0.0.1", "--port", "$BackendPort") `
        -WorkingDirectory $RepoRoot `
        -PassThru `
        -NoNewWindow

    Write-Host "Starting TwinPilot frontend ($FrontendModeLabel) on http://localhost:$FrontendPort ..." -ForegroundColor Cyan
    $FrontendProc = Start-Process -FilePath "cmd.exe" `
        -ArgumentList @("/c", $FrontendScriptCmd) `
        -WorkingDirectory $RepoRoot `
        -PassThru `
        -NoNewWindow

    $HealthUrl = "http://127.0.0.1:$BackendPort/health"
    $FrontendUrl = "http://localhost:$FrontendPort"
    $Deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
    $HealthPayload = $null

    while ((Get-Date) -lt $Deadline) {
        if ($BackendProc.HasExited) {
            throw "Backend exited prematurely with code $($BackendProc.ExitCode)."
        }
        try {
            $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
            if ($resp.status -eq "ok") {
                $HealthPayload = $resp
                break
            }
        } catch {
            Start-Sleep -Milliseconds 350
        }
    }
    if ($null -eq $HealthPayload) {
        throw "Timed out waiting for $HealthUrl after $HealthTimeoutSec s."
    }

    $FrontendDeadline = (Get-Date).AddSeconds(20)
    $FrontendReady = $false
    while ((Get-Date) -lt $FrontendDeadline) {
        if ($FrontendProc.HasExited) {
            throw "Frontend exited prematurely with code $($FrontendProc.ExitCode)."
        }
        try {
            $fResp = Invoke-WebRequest -Uri $FrontendUrl -UseBasicParsing -TimeoutSec 2
            if ($fResp.StatusCode -ge 200 -and $fResp.StatusCode -lt 500) {
                $FrontendReady = $true
                break
            }
        } catch {
            Start-Sleep -Milliseconds 300
        }
    }
    if (-not $FrontendReady) {
        throw "Timed out waiting for $FrontendUrl."
    }

    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host " TwinPilot Demo Ready" -ForegroundColor Green
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host " Cockpit URL   : $FrontendUrl"
    Write-Host " Frontend Mode : $FrontendModeLabel"
    Write-Host " API Health    : $HealthUrl"
    Write-Host " Offline Mode  : $($HealthPayload.offline_mode)"
    Write-Host " LLM Provider  : $($HealthPayload.llm_provider) ($($HealthPayload.llm_model))"
    Write-Host " Surrogate     : $($HealthPayload.surrogate_status)"
    Write-Host " Process Pool  : $($HealthPayload.pool_status)"
    Write-Host " Ledger WAL    : $($HealthPayload.ledger_journal_mode) (verified=$($HealthPayload.ledger_verified))"
    Write-Host " Log File      : $($HealthPayload.log_file)"
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host "Press Ctrl+C to stop both services cleanly."

    while (-not $BackendProc.HasExited -and -not $FrontendProc.HasExited) {
        Start-Sleep -Milliseconds 500
    }
}
finally {
    Write-Host "`nStopping TwinPilot services..." -ForegroundColor Yellow
    Stop-ProcessTree -Proc $FrontendProc
    Stop-ProcessTree -Proc $BackendProc
    Pop-Location
}

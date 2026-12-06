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

function Get-PortListenerPid {
    param([int]$Port)
    $netstatLines = netstat.exe -ano -p tcp 2>$null
    foreach ($line in $netstatLines) {
        $columns = @($line.Trim() -split "\s+" | Where-Object { $_ })
        if ($columns.Count -ge 5 -and
            $columns[0] -eq "TCP" -and
            $columns[1].EndsWith(":$Port", [StringComparison]::OrdinalIgnoreCase) -and
            $columns[3] -eq "LISTENING" -and
            $columns[4] -match "^\d+$") {
            return [int]$columns[4]
        }
    }
    return $null
}

function Stop-PreviousTwinPilotListener {
    param(
        [int]$Port,
        [ValidateSet("backend", "frontend")][string]$Service
    )

    $allProcesses = @(Get-CimInstance Win32_Process)
    $frontendPath = $FrontendDir.TrimEnd("\").Replace("/", "\")
    if ($Service -eq "backend") {
        $matches = @($allProcesses | Where-Object {
            $_.Name -match "^python(w)?\.exe$" -and
            $_.CommandLine -match "(?i)-m\s+uvicorn\s+backend\.api\.app:app"
        })
    } else {
        $matches = @($allProcesses | Where-Object {
            $_.Name -eq "node.exe" -and
            $null -ne $_.CommandLine -and
            $_.CommandLine.IndexOf($frontendPath, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
            $_.CommandLine -match "(?i)vite.*(preview|dev)"
        })
    }

    if ($matches.Count -eq 0) {
        $occupiedPid = Get-PortListenerPid -Port $Port
        if ($null -ne $occupiedPid) {
            $occupied = Get-CimInstance Win32_Process -Filter "ProcessId=$occupiedPid"
            $owner = if ($occupied) { "$($occupied.Name) (PID $occupiedPid)" } else { "PID $occupiedPid" }
            throw "Port $Port is in use by $owner, not a recognizable TwinPilot $Service process. Close it or choose another port."
        }
        return
    }

    if ($matches.Count -gt 0) {
        Write-Host "Restarting the previous TwinPilot $Service on port $Port to clear demo state ..." -ForegroundColor Yellow
        $matchingIds = @($matches | ForEach-Object { [int]$_.ProcessId })
        $roots = @($matches | Where-Object { $matchingIds -notcontains [int]$_.ParentProcessId })
        if ($roots.Count -eq 0) { $roots = @($matches | Select-Object -First 1) }
        foreach ($process in $roots) {
            if (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue) {
                $null = & taskkill.exe /F /T /PID $process.ProcessId 2>&1
                if ($LASTEXITCODE -ne 0) {
                    $stillRunning = Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue
                    if ($stillRunning) {
                        try { $stillRunning.Kill() } catch {}
                    }
                }
            }
        }
    }

    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline -and $null -ne (Get-PortListenerPid -Port $Port)) {
        Start-Sleep -Milliseconds 250
    }
    if ($null -ne (Get-PortListenerPid -Port $Port)) {
        throw "TwinPilot $Service did not release port $Port after restart."
    }
}

try {
    # A healthy old API is still stale demo state. Restart only recognizable
    # TwinPilot services; refuse to take over unrelated applications.
    Stop-PreviousTwinPilotListener -Port $BackendPort -Service "backend"
    Stop-PreviousTwinPilotListener -Port $FrontendPort -Service "frontend"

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

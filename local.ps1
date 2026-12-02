<#
.SYNOPSIS
    Starts the Deborah server locally on Windows while keeping configured live integrations.
.DESCRIPTION
    Loads environment configuration (process env -> .env -> optional ..\workproccess\tokens.env),
    resolves Windows paths for Firebase service account JSON, sets local HTTP server overrides
    (NODE_ENV=development, COOKIE_SECURE=false, localhost URLs), runs preflight checks, and
    launches Node.js. Never prints secret values.
#>
[CmdletBinding()]
param(
    [int]$Port = 0,
    [string]$HostAddr = '0.0.0.0',
    [switch]$Watch,
    [switch]$Install,
    [string]$EnvFile = '',
    [switch]$NoFallbackTokens,
    [switch]$KeepRemoteUrls,
    [switch]$Open,
    [switch]$CheckOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = $PSScriptRoot
$ParentRoot = Split-Path -Parent $RepoRoot

function Import-EnvFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [string[]]$AllowedPrefixes = @(),
        [string[]]$AllowedExact = @(),
        [switch]$OverrideExisting
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return $false
    }

    $lines = Get-Content -LiteralPath $Path -Encoding UTF8
    foreach ($rawLine in $lines) {
        if ($null -eq $rawLine) { continue }
        $line = $rawLine.Trim()
        if ($line.Length -eq 0 -or $line.StartsWith('#')) { continue }

        if ($line.StartsWith('export ')) {
            $line = $line.Substring(7).Trim()
        }

        $eqIdx = $line.IndexOf('=')
        if ($eqIdx -le 0) { continue }

        $key = $line.Substring(0, $eqIdx).Trim()
        if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { continue }

        $val = $line.Substring($eqIdx + 1).Trim()
        if ($val.Length -ge 2) {
            if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
                $val = $val.Substring(1, $val.Length - 2)
            }
        }

        if ($AllowedPrefixes.Count -gt 0 -or $AllowedExact.Count -gt 0) {
            $isAllowed = $false
            foreach ($exact in $AllowedExact) {
                if ($key -eq $exact) { $isAllowed = $true; break }
            }
            if (-not $isAllowed) {
                foreach ($prefix in $AllowedPrefixes) {
                    if ($key.StartsWith($prefix)) { $isAllowed = $true; break }
                }
            }
            if (-not $isAllowed) { continue }
        }

        $existing = [Environment]::GetEnvironmentVariable($key, 'Process')
        if (-not $OverrideExisting -and -not [string]::IsNullOrEmpty($existing)) {
            continue
        }

        [Environment]::SetEnvironmentVariable($key, $val, 'Process')
    }

    return $true
}

function Resolve-FirebaseConfig {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [Parameter(Mandatory = $true)][string]$Parent,
        [switch]$DisableFallback
    )

    $saInline = [Environment]::GetEnvironmentVariable('FIREBASE_SERVICE_ACCOUNT', 'Process')
    if (-not [string]::IsNullOrWhiteSpace($saInline)) {
        if ([string]::IsNullOrWhiteSpace($env:FIREBASE_DATABASE_URL)) {
            $env:FIREBASE_DATABASE_URL = 'https://sessiya-11767-default-rtdb.firebaseio.com'
        }
        return @{
            Mode   = 'LIVE'
            Source = 'FIREBASE_SERVICE_ACCOUNT (inline env)'
            DbUrl  = $env:FIREBASE_DATABASE_URL
        }
    }

    $candidates = New-Object System.Collections.Generic.List[string]
    $configured = [Environment]::GetEnvironmentVariable('FIREBASE_SERVICE_ACCOUNT_PATH', 'Process')
    if ([string]::IsNullOrWhiteSpace($configured)) {
        $configured = [Environment]::GetEnvironmentVariable('GOOGLE_APPLICATION_CREDENTIALS', 'Process')
    }

    if (-not [string]::IsNullOrWhiteSpace($configured)) {
        $candidates.Add($configured)
        if (-not [System.IO.Path]::IsPathRooted($configured)) {
            $candidates.Add((Join-Path $Root $configured))
        }
    }

    $candidates.Add((Join-Path $Root 'firebase-service-account.json'))
    $repoAdminSdks = @(Get-ChildItem -Path $Root -Filter '*-firebase-adminsdk-*.json' -File -ErrorAction SilentlyContinue | Sort-Object Name)
    foreach ($f in $repoAdminSdks) {
        $candidates.Add($f.FullName)
    }

    if (-not $DisableFallback) {
        $uploadsDir = Join-Path $Parent 'workproccess\uploads'
        if (Test-Path -LiteralPath $uploadsDir -PathType Container) {
            if (-not [string]::IsNullOrWhiteSpace($configured)) {
                $leaf = [System.IO.Path]::GetFileName($configured)
                if (-not [string]::IsNullOrWhiteSpace($leaf)) {
                    $candidates.Add((Join-Path $uploadsDir $leaf))
                }
            }
            $uploadAdminSdks = @(Get-ChildItem -Path $uploadsDir -Filter '*-firebase-adminsdk-*.json' -File -ErrorAction SilentlyContinue | Sort-Object Name)
            foreach ($f in $uploadAdminSdks) {
                $candidates.Add($f.FullName)
            }
        }
    }

    $resolvedPath = $null
    foreach ($cand in $candidates) {
        if ([string]::IsNullOrWhiteSpace($cand)) { continue }
        if (Test-Path -LiteralPath $cand -PathType Leaf) {
            $resolvedPath = (Resolve-Path -LiteralPath $cand).Path
            break
        }
    }

    if ($null -ne $resolvedPath) {
        $env:FIREBASE_SERVICE_ACCOUNT_PATH = $resolvedPath
        if ([string]::IsNullOrWhiteSpace($env:FIREBASE_DATABASE_URL)) {
            $env:FIREBASE_DATABASE_URL = 'https://sessiya-11767-default-rtdb.firebaseio.com'
        }
        return @{
            Mode   = 'LIVE'
            Source = (Split-Path -Leaf $resolvedPath)
            DbUrl  = $env:FIREBASE_DATABASE_URL
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($env:FIREBASE_CLIENT_EMAIL) -and -not [string]::IsNullOrWhiteSpace($env:FIREBASE_PRIVATE_KEY)) {
        if ([string]::IsNullOrWhiteSpace($env:FIREBASE_DATABASE_URL)) {
            $env:FIREBASE_DATABASE_URL = 'https://sessiya-11767-default-rtdb.firebaseio.com'
        }
        return @{
            Mode   = 'LIVE'
            Source = 'FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY'
            DbUrl  = $env:FIREBASE_DATABASE_URL
        }
    }

    return @{
        Mode   = 'LOCAL FALLBACK'
        Source = 'data/db.json'
        DbUrl  = 'local-file'
    }
}

function Test-PortAvailable {
    param([Parameter(Mandatory = $true)][int]$PortNumber)
    $listener = $null
    try {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $PortNumber)
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        if ($null -ne $listener) {
            try { $listener.Stop() } catch {}
        }
    }
}

# -- 1. Load environment configuration --
$LoadedSources = New-Object System.Collections.Generic.List[string]
$LoadedSources.Add('process-env')

$PrimaryEnvPath = if ([string]::IsNullOrWhiteSpace($EnvFile)) {
    Join-Path $RepoRoot '.env'
} else {
    $EnvFile
}

if (Import-EnvFile -Path $PrimaryEnvPath) {
    $LoadedSources.Add((Split-Path -Leaf $PrimaryEnvPath))
}

if (-not $NoFallbackTokens) {
    $FallbackTokensPath = Join-Path $ParentRoot 'workproccess\tokens.env'
    $RuntimePrefixes = @(
        'FIREBASE_', 'GOOGLE_', 'GEMINI_', 'CANVA_', 'DATABASE_', 'REDIS_',
        'SMTP_', 'EMAIL_', 'POSTMARK_', 'TELEGRAM_', 'TURNSTILE_', 'VAPID_', 'FCM_', 'LOG_'
    )
    $RuntimeExact = @('ADMIN_USER', 'ADMIN_PASS', 'SESSION_SECRET', 'PORT', 'HOST')
    if (Import-EnvFile -Path $FallbackTokensPath -AllowedPrefixes $RuntimePrefixes -AllowedExact $RuntimeExact) {
        $LoadedSources.Add('..\workproccess\tokens.env')
    }
}

# -- 2. Resolve Firebase & Local Server Settings --
$FbStatus = Resolve-FirebaseConfig -Root $RepoRoot -Parent $ParentRoot -DisableFallback:$NoFallbackTokens

$EffectivePort = 3000
if ($Port -gt 0) {
    $EffectivePort = $Port
} elseif (-not [string]::IsNullOrWhiteSpace($env:PORT)) {
    $parsedPort = 0
    if ([int]::TryParse($env:PORT, [ref]$parsedPort) -and $parsedPort -gt 0 -and $parsedPort -le 65535) {
        $EffectivePort = $parsedPort
    }
}

if ($EffectivePort -lt 1 -or $EffectivePort -gt 65535) {
    Write-Error "Invalid port: $EffectivePort. Must be between 1 and 65535."
    exit 1
}

$env:NODE_ENV = 'development'
$env:PORT = "$EffectivePort"
$env:HOST = $HostAddr
$env:COOKIE_SECURE = 'false'

if (-not $KeepRemoteUrls) {
    $env:SITE_URL = "http://localhost:$EffectivePort"
    $env:BASE_URL = "http://localhost:$EffectivePort"
}

# -- 3. Preflight checks (Node, npm, node_modules, port) --
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $NodeCmd) {
    Write-Error 'Node.js was not found in PATH. Install Node.js >= 20.12.0.'
    exit 1
}

$NodeVerRaw = (& node -v).Trim()
$NodeVerClean = ($NodeVerRaw.TrimStart('v') -replace '-.*$', '')
$MinNodeVer = [version]'20.12.0'
try {
    $ParsedNodeVer = [version]$NodeVerClean
    if ($ParsedNodeVer -lt $MinNodeVer) {
        Write-Error "Node.js $NodeVerRaw is too old. Required >= 20.12.0."
        exit 1
    }
} catch {
    Write-Warning "Could not parse Node.js version '$NodeVerRaw'; continuing."
}

$NodeModulesPath = Join-Path $RepoRoot 'node_modules'
$HasNodeModules = Test-Path -LiteralPath $NodeModulesPath -PathType Container
$NeedsInstall = $Install -or (-not $HasNodeModules)

$NpmCmd = Get-Command npm -ErrorAction SilentlyContinue
if ($NeedsInstall -and $null -eq $NpmCmd) {
    Write-Error 'npm was not found in PATH, and dependencies need installation.'
    exit 1
}

if ($NeedsInstall -and -not $CheckOnly) {
    $LockFilePath = Join-Path $RepoRoot 'package-lock.json'
    $UseCi = Test-Path -LiteralPath $LockFilePath -PathType Leaf
    $NpmSubCmd = if ($UseCi) { 'ci' } else { 'install' }
    Write-Host ("[SETUP] Installing npm dependencies (npm {0})..." -f $NpmSubCmd) -ForegroundColor Yellow
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        Push-Location -LiteralPath $RepoRoot
        if ($UseCi) {
            & npm ci
        } else {
            & npm install
        }
        $npmExit = $LASTEXITCODE
    } finally {
        Pop-Location
        $ErrorActionPreference = $prevEap
    }
    if ($npmExit -ne 0) {
        Write-Error "npm $NpmSubCmd failed with exit code $npmExit."
        exit $npmExit
    }
    $HasNodeModules = Test-Path -LiteralPath $NodeModulesPath -PathType Container
}

$PortFree = Test-PortAvailable -PortNumber $EffectivePort
if (-not $PortFree) {
    if ($CheckOnly) {
        Write-Warning "Port $EffectivePort is already in use. Run with -Port $($EffectivePort + 1)."
    } else {
        Write-Error "Port $EffectivePort is already in use. Stop the other process or run: .\local.ps1 -Port $($EffectivePort + 1)"
        exit 1
    }
}

# -- 4. Status Banner (no secret values) --
$LocalUrl = "http://localhost:$EffectivePort"
$PgStatus = if ([string]::IsNullOrWhiteSpace($env:DATABASE_URL)) { 'NOT SET (optional - limited admin modules)' } else { 'CONFIGURED' }
$RedisStatus = if ([string]::IsNullOrWhiteSpace($env:REDIS_URL)) { 'NOT SET (MemoryStore)' } else { 'CONFIGURED' }
$GeminiModel = if ([string]::IsNullOrWhiteSpace($env:GEMINI_MODEL)) { 'gemini-3.6-flash' } else { $env:GEMINI_MODEL }
$GeminiStatus = if ([string]::IsNullOrWhiteSpace($env:GEMINI_API_KEY)) { 'NOT SET' } else { "CONFIGURED ($GeminiModel)" }
$GoogleStatus = if (-not [string]::IsNullOrWhiteSpace($env:GOOGLE_CLIENT_ID) -and -not [string]::IsNullOrWhiteSpace($env:GOOGLE_CLIENT_SECRET)) { 'CONFIGURED' } else { 'NOT SET' }
$CanvaStatus = if (-not [string]::IsNullOrWhiteSpace($env:CANVA_CLIENT_ID) -and -not [string]::IsNullOrWhiteSpace($env:CANVA_CLIENT_SECRET)) { 'CONFIGURED' } else { 'NOT SET' }
$EmailStatus = if ([string]::IsNullOrWhiteSpace($env:EMAIL_PROVIDER)) { 'mock (default)' } else { $env:EMAIL_PROVIDER }
$TelegramStatus = if ([string]::IsNullOrWhiteSpace($env:TELEGRAM_BOT_TOKEN)) { 'NOT SET' } else { 'CONFIGURED' }
$DepsStatus = if ($HasNodeModules) { 'READY' } else { 'MISSING (auto-install on start)' }
$PortStatusText = if ($PortFree) { 'FREE' } else { 'BUSY' }
$WatchLabel = if ($Watch) { 'ON (node --watch)' } else { 'OFF' }

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  DEBORAH - LOCAL DEVELOPMENT LAUNCHER' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ("  Mode        : LOCAL DEV (NODE_ENV=development)")
Write-Host ("  URL         : {0}" -f $LocalUrl)
Write-Host ("  Bind        : {0}:{1} (port {2})" -f $HostAddr, $EffectivePort, $PortStatusText)
Write-Host ("  Node.js     : {0} | Deps: {1}" -f $NodeVerRaw, $DepsStatus)
Write-Host ("  Watch       : {0}" -f $WatchLabel)
Write-Host ("  Env sources : {0}" -f ($LoadedSources -join ' -> '))
Write-Host '------------------------------------------------------------' -ForegroundColor DarkGray
Write-Host ("  Firebase    : {0} ({1})" -f $FbStatus.Mode, $FbStatus.Source)
if ($FbStatus.Mode -eq 'LIVE') {
    Write-Host ("  Firebase DB : {0}" -f $FbStatus.DbUrl)
}
Write-Host ("  PostgreSQL  : {0}" -f $PgStatus)
Write-Host ("  Redis       : {0}" -f $RedisStatus)
Write-Host ("  Gemini AI   : {0}" -f $GeminiStatus)
Write-Host ("  Google OIDC : {0}" -f $GoogleStatus)
Write-Host ("  Canva OAuth : {0}" -f $CanvaStatus)
Write-Host ("  Email       : {0}" -f $EmailStatus)
Write-Host ("  Telegram    : {0}" -f $TelegramStatus)
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

if ($CheckOnly) {
    Write-Host '[CHECK] Preflight checks passed.' -ForegroundColor Green
    exit 0
}

# -- 5. Start server --
if ($Open) {
    $psExe = (Get-Process -Id $PID).Path
    $openCmd = "Start-Sleep -Seconds 2; Start-Process '$LocalUrl'"
    Start-Process -FilePath $psExe -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-Command', $openCmd) | Out-Null
}

if ($Watch) {
    Write-Host '[START] Running: node --watch server.js' -ForegroundColor Green
} else {
    Write-Host '[START] Running: node server.js' -ForegroundColor Green
}

$prevEapRun = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$exitCode = 0
try {
    Push-Location -LiteralPath $RepoRoot
    if ($Watch) {
        & node --watch server.js
    } else {
        & node server.js
    }
    $exitCode = $LASTEXITCODE
} finally {
    Pop-Location
    $ErrorActionPreference = $prevEapRun
}

exit $exitCode

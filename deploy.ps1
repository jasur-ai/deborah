<#
.SYNOPSIS
    Pre-flight check, safe Git push, Render deploy trigger/monitor, and health check for Deborah.
.DESCRIPTION
    Enforces branch/sync checks, scans changed files and diffs for accidental secrets,
    runs local verification gates, pushes to GitHub, tracks or triggers Render deployment,
    and verifies the live /health endpoint. Never prints secret values.
#>
[CmdletBinding()]
param(
    [string]$Message = '',
    [string]$Branch = 'main',
    [switch]$Status,
    [switch]$Retry,
    [switch]$DryRun,
    [switch]$SkipChecks,
    [switch]$FullChecks,
    [switch]$NoWait,
    [string]$ServiceId = '',
    [string]$LiveUrl = 'https://deborah-ncj.onrender.com',
    [int]$TimeoutSec = 420
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RepoRoot = $PSScriptRoot
$ParentRoot = Split-Path -Parent $RepoRoot

function Get-Prop {
    param(
        [AllowNull()]$Obj,
        [Parameter(Mandatory = $true)][string]$Name,
        $Default = $null
    )
    if ($null -eq $Obj) { return $Default }
    if ($Obj -is [System.Collections.IDictionary]) {
        if ($Obj.Contains($Name)) { return $Obj[$Name] }
        return $Default
    }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -ne $prop) { return $prop.Value }
    return $Default
}

function Read-ConfigValueFromFiles {
    param(
        [Parameter(Mandatory = $true)][string]$Key,
        [string[]]$Files = @()
    )

    $procVal = [Environment]::GetEnvironmentVariable($Key, 'Process')
    if (-not [string]::IsNullOrWhiteSpace($procVal)) {
        return $procVal
    }

    foreach ($file in $Files) {
        if ([string]::IsNullOrWhiteSpace($file) -or -not (Test-Path -LiteralPath $file -PathType Leaf)) {
            continue
        }
        $lines = Get-Content -LiteralPath $file -Encoding UTF8
        foreach ($rawLine in $lines) {
            if ($null -eq $rawLine) { continue }
            $line = $rawLine.Trim()
            if ($line.Length -eq 0 -or $line.StartsWith('#')) { continue }
            if ($line.StartsWith('export ')) {
                $line = $line.Substring(7).Trim()
            }
            $eqIdx = $line.IndexOf('=')
            if ($eqIdx -le 0) { continue }
            $k = $line.Substring(0, $eqIdx).Trim()
            if ($k -ne $Key) { continue }
            $val = $line.Substring($eqIdx + 1).Trim()
            if ($val.Length -ge 2) {
                if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
                    $val = $val.Substring(1, $val.Length - 2)
                }
            }
            if (-not [string]::IsNullOrWhiteSpace($val)) {
                return $val
            }
        }
    }

    return $null
}

function Invoke-GitCapture {
    param([Parameter(Mandatory = $true)][string[]]$GitArgs)

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $out = $null
    $code = 0
    try {
        $out = & git -C $RepoRoot @GitArgs 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }

    $lines = @()
    if ($null -ne $out) {
        foreach ($item in @($out)) {
            $lines += $item.ToString()
        }
    }

    if ($code -ne 0) {
        $msg = ($lines -join "`n").Trim()
        throw "git $($GitArgs -join ' ') failed (exit $code): $msg"
    }

    return $lines
}

function Invoke-GitStream {
    param([Parameter(Mandatory = $true)][string[]]$GitArgs)

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $code = 0
    try {
        & git -C $RepoRoot @GitArgs
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }

    if ($code -ne 0) {
        throw "git $($GitArgs -join ' ') failed with exit code $code."
    }
}

function Invoke-RepoCommand {
    param(
        [Parameter(Mandatory = $true)][string]$Command,
        [string[]]$CmdArgs = @()
    )

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $code = 0
    try {
        Push-Location -LiteralPath $RepoRoot
        & $Command @CmdArgs
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
        $ErrorActionPreference = $prevEap
    }

    if ($code -ne 0) {
        throw "$Command $($CmdArgs -join ' ') failed with exit code $code."
    }
}

function Get-GitStatusEntries {
    $lines = Invoke-GitCapture -GitArgs @('-c', 'core.quotepath=false', 'status', '-uall', '--porcelain')
    $entries = New-Object System.Collections.Generic.List[object]

    foreach ($line in $lines) {
        if ([string]::IsNullOrWhiteSpace($line) -or $line.Length -lt 4) { continue }
        $xy = $line.Substring(0, 2)
        $rawPath = $line.Substring(3).Trim()

        if ($xy.Contains('R') -and $rawPath.Contains(' -> ')) {
            $parts = $rawPath -split ' -> ', 2
            $rawPath = $parts[1].Trim()
        }

        if ($rawPath.Length -ge 2 -and $rawPath.StartsWith('"') -and $rawPath.EndsWith('"')) {
            $rawPath = $rawPath.Substring(1, $rawPath.Length - 2)
        }

        $entries.Add([PSCustomObject]@{
            Code = $xy
            Path = $rawPath
        })
    }

    return $entries.ToArray()
}

function Test-SecretGuard {
    param(
        [string[]]$FileList = @(),
        [string]$DiffText = ''
    )

    $violations = New-Object System.Collections.Generic.List[string]

    $forbiddenFilePatterns = @(
        '(^|[\\/])\.env$',
        '(^|[\\/])\.env\..+$',
        '(^|[\\/])tokens\.env$',
        '\.enc$',
        '-firebase-adminsdk-.*\.json$',
        '(^|[\\/])firebase-service-account\.json$',
        '^data[\\/]db\.json$',
        '\.(pem|key|p12|pfx)$'
    )

    foreach ($f in $FileList) {
        if ([string]::IsNullOrWhiteSpace($f)) { continue }
        $norm = $f.Replace('\', '/')
        if ($norm -eq '.env.example') { continue }
        foreach ($pat in $forbiddenFilePatterns) {
            if ($norm -match $pat) {
                $violations.Add("Forbidden sensitive file path: $f (matched '$pat')")
                break
            }
        }
    }

    if (-not [string]::IsNullOrEmpty($DiffText)) {
        $privKeyRegex = '-----BEGIN ' + '[A-Z ]*PRIVATE KEY-----'
        $secretPatterns = @(
            @{ Name = 'GitHub PAT (ghp_)'; Pattern = 'ghp_[A-Za-z0-9]{20,}' },
            @{ Name = 'Render API Token (rnd_)'; Pattern = 'rnd_[A-Za-z0-9]{20,}' },
            @{ Name = 'Google/Gemini API Key (AIza)'; Pattern = 'AIza[0-9A-Za-z_-]{30,}' },
            @{ Name = 'Private Key Block'; Pattern = $privKeyRegex }
        )

        foreach ($line in ($DiffText -split "`r?`n")) {
            if (-not $line.StartsWith('+') -or $line.StartsWith('+++')) { continue }
            $added = $line.Substring(1)
            foreach ($sp in $secretPatterns) {
                if ($added -match $sp.Pattern) {
                    $violations.Add("Potential secret in added diff line ($($sp.Name))")
                }
            }
        }
    }

    if ($violations.Count -gt 0) {
        Write-Host ''
        Write-Host '[SECRET GUARD BLOCKED DEPLOY]' -ForegroundColor Red
        foreach ($v in $violations) {
            Write-Host ("  - {0}" -f $v) -ForegroundColor Red
        }
        throw 'Secret guard blocked deployment. Remove sensitive files/tokens before committing or pushing.'
    }
}

function Get-RenderDeploys {
    param(
        [Parameter(Mandatory = $true)][string]$SvcId,
        [Parameter(Mandatory = $true)][string]$Token,
        [int]$Limit = 5
    )

    $uri = "https://api.render.com/v1/services/$SvcId/deploys?limit=$Limit"
    $headers = @{
        Authorization = "Bearer $Token"
        Accept        = 'application/json'
    }

    $resp = Invoke-RestMethod -Method Get -Uri $uri -Headers $headers -TimeoutSec 15
    $rawItems = @()
    $deploysProp = Get-Prop -Obj $resp -Name 'deploys'
    if ($null -ne $deploysProp) {
        $rawItems = @($deploysProp)
    } elseif ($resp -is [System.Array]) {
        $rawItems = @($resp)
    } elseif ($null -ne $resp) {
        $rawItems = @($resp)
    }

    $list = New-Object System.Collections.Generic.List[object]
    foreach ($item in $rawItems) {
        $d = Get-Prop -Obj $item -Name 'deploy'
        if ($null -eq $d) { $d = $item }
        $commitObj = Get-Prop -Obj $d -Name 'commit'
        $commitId = [string](Get-Prop -Obj $commitObj -Name 'id' '')
        $shortSha = if ($commitId.Length -ge 7) { $commitId.Substring(0, 7) } elseif ($commitId.Length -gt 0) { $commitId } else { '?' }
        $list.Add([PSCustomObject]@{
            Id        = [string](Get-Prop -Obj $d -Name 'id' '?')
            CommitId  = $commitId
            ShortSha  = $shortSha
            Status    = [string](Get-Prop -Obj $d -Name 'status' 'unknown')
            Trigger   = [string](Get-Prop -Obj $d -Name 'trigger' '?')
            CreatedAt = [string](Get-Prop -Obj $d -Name 'createdAt' '')
        })
    }

    return $list.ToArray()
}

function Start-RenderDeploy {
    param(
        [Parameter(Mandatory = $true)][string]$SvcId,
        [Parameter(Mandatory = $true)][string]$Token,
        [Parameter(Mandatory = $true)][string]$CommitSha
    )

    $uri = "https://api.render.com/v1/services/$SvcId/deploys"
    $headers = @{
        Authorization  = "Bearer $Token"
        Accept         = 'application/json'
        'Content-Type' = 'application/json'
    }
    $body = (@{ commitId = $CommitSha } | ConvertTo-Json -Compress)
    $resp = Invoke-RestMethod -Method Post -Uri $uri -Headers $headers -Body $body -TimeoutSec 20
    $d = Get-Prop -Obj $resp -Name 'deploy'
    if ($null -eq $d) { $d = $resp }
    return [PSCustomObject]@{
        Id     = [string](Get-Prop -Obj $d -Name 'id' '?')
        Status = [string](Get-Prop -Obj $d -Name 'status' 'created')
    }
}

function Test-LiveHealth {
    param([Parameter(Mandatory = $true)][string]$BaseUrl)

    $cleanBase = $BaseUrl.TrimEnd('/')
    $endpoints = @("$cleanBase/health", "$cleanBase/")
    foreach ($ep in $endpoints) {
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        try {
            $resp = Invoke-WebRequest -Uri $ep -Method Get -TimeoutSec 15 -UseBasicParsing
            $sw.Stop()
            $code = [int]$resp.StatusCode
            return [PSCustomObject]@{
                Ok         = ($code -ge 200 -and $code -lt 400)
                StatusCode = $code
                Endpoint   = $ep
                ElapsedMs  = [int]$sw.ElapsedMilliseconds
                Detail     = 'OK'
            }
        } catch {
            $sw.Stop()
            $webResp = $null
            if ($null -ne $_.Exception -and $null -ne (Get-Prop -Obj $_.Exception -Name 'Response')) {
                $webResp = $_.Exception.Response
            }
            if ($null -ne $webResp) {
                $statusCode = [int]$webResp.StatusCode
                if ($ep.EndsWith('/health') -and $statusCode -eq 404) {
                    continue
                }
                return [PSCustomObject]@{
                    Ok         = $false
                    StatusCode = $statusCode
                    Endpoint   = $ep
                    ElapsedMs  = [int]$sw.ElapsedMilliseconds
                    Detail     = $_.Exception.Message
                }
            }
            return [PSCustomObject]@{
                Ok         = $false
                StatusCode = 0
                Endpoint   = $ep
                ElapsedMs  = [int]$sw.ElapsedMilliseconds
                Detail     = $_.Exception.Message
            }
        }
    }

    return [PSCustomObject]@{
        Ok         = $false
        StatusCode = 0
        Endpoint   = "$cleanBase/health"
        ElapsedMs  = 0
        Detail     = 'No reachable endpoint'
    }
}

# -- 1. Resolve deployment config (no secrets printed) --
$EnvFilesForDeploy = @(
    (Join-Path $RepoRoot '.env'),
    (Join-Path $ParentRoot 'workproccess\tokens.env')
)
$RenderToken = Read-ConfigValueFromFiles -Key 'RENDER_API_TOKEN' -Files $EnvFilesForDeploy
$EffectiveServiceId = $ServiceId
if ([string]::IsNullOrWhiteSpace($EffectiveServiceId)) {
    $cfgSvc = Read-ConfigValueFromFiles -Key 'RENDER_SERVICE_ID' -Files $EnvFilesForDeploy
    $EffectiveServiceId = if ([string]::IsNullOrWhiteSpace($cfgSvc)) { 'srv-da2kt1on74is73870umg' } else { $cfgSvc }
}

$GitCmd = Get-Command git -ErrorAction SilentlyContinue
if ($null -eq $GitCmd) {
    Write-Error 'git was not found in PATH.'
    exit 1
}

if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))) {
    Write-Error "Not a git repository: $RepoRoot"
    exit 1
}

$CurrentBranch = ((Invoke-GitCapture -GitArgs @('rev-parse', '--abbrev-ref', 'HEAD')) -join '').Trim()
$HeadFull = ((Invoke-GitCapture -GitArgs @('rev-parse', 'HEAD')) -join '').Trim()
$HeadShort = if ($HeadFull.Length -ge 7) { $HeadFull.Substring(0, 7) } else { $HeadFull }
$HeadSubject = ((Invoke-GitCapture -GitArgs @('log', '-1', '--format=%s', 'HEAD')) -join '').Trim()

# -- 2. Status Mode (read-only) --
if ($Status) {
    Write-Host ''
    Write-Host '============================================================' -ForegroundColor Cyan
    Write-Host '  DEBORAH - DEPLOYMENT STATUS' -ForegroundColor Cyan
    Write-Host '============================================================' -ForegroundColor Cyan
    Write-Host ("  Branch      : {0}" -f $CurrentBranch)
    Write-Host ("  HEAD        : {0} - {1}" -f $HeadShort, $HeadSubject)

    try {
        Invoke-GitCapture -GitArgs @('fetch', 'origin', $Branch) | Out-Null
        $lrRaw = ((Invoke-GitCapture -GitArgs @('rev-list', '--left-right', '--count', "origin/$Branch...HEAD")) -join '').Trim()
        $parts = $lrRaw -split '\s+'
        if ($parts.Count -ge 2) {
            Write-Host ("  Sync vs org : behind {0} / ahead {1} (origin/{2})" -f $parts[0], $parts[1], $Branch)
        }
    } catch {
        Write-Warning ("Could not fetch origin/{0}: {1}" -f $Branch, $_.Exception.Message)
    }

    $dirtyNow = @(Get-GitStatusEntries)
    Write-Host ("  WorkingTree : {0}" -f $(if ($dirtyNow.Count -eq 0) { 'CLEAN' } else { "$($dirtyNow.Count) uncommitted item(s)" }))

    Write-Host '------------------------------------------------------------' -ForegroundColor DarkGray
    if (-not [string]::IsNullOrWhiteSpace($RenderToken)) {
        try {
            $deploys = @(Get-RenderDeploys -SvcId $EffectiveServiceId -Token $RenderToken -Limit 5)
            Write-Host ("  Render Svc  : {0} (recent {1} deploys)" -f $EffectiveServiceId, $deploys.Count)
            foreach ($d in $deploys) {
                Write-Host ("    - {0} | {1} | {2,-14} | {3}" -f $d.Id, $d.ShortSha, $d.Status, $d.Trigger)
            }
        } catch {
            Write-Warning ("Render API check failed: {0}" -f $_.Exception.Message)
        }
    } else {
        Write-Host '  Render API  : token not set (skipping Render API list)'
    }

    Write-Host '------------------------------------------------------------' -ForegroundColor DarkGray
    $health = Test-LiveHealth -BaseUrl $LiveUrl
    $healthLabel = if ($health.Ok) { "OK (HTTP $($health.StatusCode), $($health.ElapsedMs)ms)" } else { "FAILED (HTTP $($health.StatusCode): $($health.Detail))" }
    Write-Host ("  Live URL    : {0}" -f $health.Endpoint)
    Write-Host ("  Health      : {0}" -f $healthLabel)
    Write-Host '============================================================' -ForegroundColor Cyan
    Write-Host ''
    exit 0
}

# -- 3. Preflight Checks for Deploy / DryRun / Retry --
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $NodeCmd) {
    Write-Error 'Node.js was not found in PATH.'
    exit 1
}

if ($CurrentBranch -ne $Branch) {
    Write-Error "Current branch is '$CurrentBranch', expected '$Branch'. Switch branch or pass -Branch $CurrentBranch."
    exit 1
}

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ("  DEBORAH - DEPLOY PIPELINE{0}" -f $(if ($DryRun) { ' [DRY-RUN]' } else { '' })) -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ("  Branch      : {0} (HEAD {1})" -f $Branch, $HeadShort)
Write-Host ("  Service ID  : {0}" -f $EffectiveServiceId)
Write-Host ("  Live URL    : {0}" -f $LiveUrl)

Write-Host '[1/6] Checking remote sync...' -ForegroundColor Yellow
Invoke-GitStream -GitArgs @('fetch', 'origin', $Branch)
$syncRaw = ((Invoke-GitCapture -GitArgs @('rev-list', '--left-right', '--count', "origin/$Branch...HEAD")) -join '').Trim()
$syncParts = $syncRaw -split '\s+'
$BehindCount = [int]$syncParts[0]
$AheadCount = [int]$syncParts[1]

if ($BehindCount -gt 0) {
    Write-Error "Local branch '$Branch' is behind origin/$Branch by $BehindCount commit(s). Run: git pull --rebase origin $Branch"
    exit 1
}
Write-Host ("      Sync OK (ahead={0}, behind={1})" -f $AheadCount, $BehindCount)

# -- 4. Working Tree & Secret Guard --
Write-Host '[2/6] Inspecting working tree & running Secret Guard...' -ForegroundColor Yellow
$StatusEntries = @(Get-GitStatusEntries)
$CommittedNew = $false

if ($StatusEntries.Count -gt 0) {
    if ($Retry -and [string]::IsNullOrWhiteSpace($Message)) {
        Write-Error 'Working tree has uncommitted changes. Commit them or pass -Message before running -Retry.'
        exit 1
    }
    if ([string]::IsNullOrWhiteSpace($Message)) {
        Write-Host '  Uncommitted changes found:' -ForegroundColor Red
        foreach ($e in $StatusEntries) {
            Write-Host ("    {0} {1}" -f $e.Code, $e.Path)
        }
        Write-Error 'Working tree is dirty. Pass -Message "your commit message" to commit and deploy, or commit manually.'
        exit 1
    }

    $candidateFiles = @($StatusEntries | ForEach-Object { $_.Path })
    $workDiffLines = Invoke-GitCapture -GitArgs @('diff', 'HEAD')
    Test-SecretGuard -FileList $candidateFiles -DiffText ($workDiffLines -join "`n")

    if ($DryRun) {
        Write-Host ("      [DRY-RUN] Secret Guard PASSED on {0} file(s):" -f $candidateFiles.Count) -ForegroundColor Green
        foreach ($cf in $candidateFiles) {
            Write-Host ("        + {0}" -f $cf)
        }
        Write-Host ("      [DRY-RUN] Would commit with message: `"{0}`"" -f $Message)
    } else {
        foreach ($cf in $candidateFiles) {
            Invoke-GitCapture -GitArgs @('add', '--', $cf) | Out-Null
        }
        $stagedFiles = Invoke-GitCapture -GitArgs @('diff', '--cached', '--name-only')
        $stagedDiff = Invoke-GitCapture -GitArgs @('diff', '--cached')
        Test-SecretGuard -FileList $stagedFiles -DiffText ($stagedDiff -join "`n")
        Invoke-GitStream -GitArgs @('commit', '-m', $Message)
        $CommittedNew = $true
        $HeadFull = ((Invoke-GitCapture -GitArgs @('rev-parse', 'HEAD')) -join '').Trim()
        $HeadShort = if ($HeadFull.Length -ge 7) { $HeadFull.Substring(0, 7) } else { $HeadFull }
    }
} else {
    if ($AheadCount -gt 0) {
        $unpushedFiles = Invoke-GitCapture -GitArgs @('diff', '--name-only', "origin/$Branch..HEAD")
        $unpushedDiff = Invoke-GitCapture -GitArgs @('diff', "origin/$Branch..HEAD")
        Test-SecretGuard -FileList $unpushedFiles -DiffText ($unpushedDiff -join "`n")
    }
    Write-Host '      Working tree clean; Secret Guard PASSED.' -ForegroundColor Green
}

# -- 5. Pre-Deploy Verification Gate --
if ($SkipChecks) {
    Write-Host '[3/6] Pre-deploy checks skipped (-SkipChecks).' -ForegroundColor DarkYellow
} else {
    Write-Host '[3/6] Running pre-deploy verification checks...' -ForegroundColor Yellow
    Invoke-RepoCommand -Command 'node' -CmdArgs @('--check', 'server.js')
    Write-Host '      node --check server.js: PASS' -ForegroundColor Green

    $hasNodeModules = Test-Path -LiteralPath (Join-Path $RepoRoot 'node_modules') -PathType Container
    if ($hasNodeModules) {
        Invoke-RepoCommand -Command 'npm' -CmdArgs @('run', 'typecheck')
        Write-Host '      npm run typecheck: PASS' -ForegroundColor Green
        Invoke-RepoCommand -Command 'npm' -CmdArgs @('run', 'test:views')
        Write-Host '      npm run test:views: PASS' -ForegroundColor Green
        if ($FullChecks) {
            Invoke-RepoCommand -Command 'npm' -CmdArgs @('run', 'design:check')
            Write-Host '      npm run design:check: PASS' -ForegroundColor Green
        }
    } else {
        Write-Warning 'node_modules not installed locally; ran node --check only (run .\local.ps1 -Install for full local checks).'
    }
}

# -- 6. Push to GitHub --
$syncAfterRaw = ((Invoke-GitCapture -GitArgs @('rev-list', '--left-right', '--count', "origin/$Branch...HEAD")) -join '').Trim()
$AheadAfter = [int](($syncAfterRaw -split '\s+')[1])
$DidPush = $false

if ($DryRun) {
    if (-not $Retry) {
        if ($AheadAfter -gt 0 -or $CommittedNew -or ($StatusEntries.Count -gt 0)) {
            Write-Host ("[4/6] [DRY-RUN] Would run: git push origin {0}" -f $Branch) -ForegroundColor Cyan
        } else {
            Write-Host ("[4/6] [DRY-RUN] Branch already up to date with origin/{0} (no push needed)." -f $Branch) -ForegroundColor Cyan
        }
    } else {
        Write-Host '[4/6] [DRY-RUN] -Retry specified (skipping git push).' -ForegroundColor Cyan
    }
    Write-Host ("[5/6] [DRY-RUN] Would monitor/trigger Render service {0} (token: {1})" -f $EffectiveServiceId, $(if ([string]::IsNullOrWhiteSpace($RenderToken)) { 'NOT SET' } else { 'SET' })) -ForegroundColor Cyan
    Write-Host ("[6/6] [DRY-RUN] Would verify live health at {0}/health" -f $LiveUrl.TrimEnd('/')) -ForegroundColor Cyan
    Write-Host ''
    Write-Host '[DRY-RUN] All safety and preflight gates passed. No changes were pushed.' -ForegroundColor Green
    exit 0
}

if (-not $Retry) {
    if ($AheadAfter -gt 0) {
        Write-Host ("[4/6] Pushing {0} commit(s) to origin/{1}..." -f $AheadAfter, $Branch) -ForegroundColor Yellow
        Invoke-GitStream -GitArgs @('push', 'origin', $Branch)
        $DidPush = $true
    } else {
        Write-Host ("[4/6] Already up to date with origin/{0}. Use -Retry to re-trigger Render deploy." -f $Branch) -ForegroundColor Green
    }
} else {
    Write-Host '[4/6] Skipping git push (-Retry mode).' -ForegroundColor DarkYellow
}

# -- 7. Render Deploy Trigger & Monitor --
Write-Host '[5/6] Render deployment...' -ForegroundColor Yellow
if ([string]::IsNullOrWhiteSpace($RenderToken)) {
    Write-Host '      RENDER_API_TOKEN not set; Render autoDeploy handles deployment from GitHub.' -ForegroundColor DarkYellow
} else {
    $targetDeployId = $null
    if ($Retry) {
        Write-Host ("      Triggering Render deploy for {0}..." -f $HeadShort)
        $created = Start-RenderDeploy -SvcId $EffectiveServiceId -Token $RenderToken -CommitSha $HeadFull
        $targetDeployId = $created.Id
        Write-Host ("      Created deploy: {0} ({1})" -f $targetDeployId, $created.Status)
    } elseif ($DidPush) {
        Write-Host ("      Waiting 10s for Render autoDeploy on commit {0}..." -f $HeadShort)
        Start-Sleep -Seconds 10
        $recent = @(Get-RenderDeploys -SvcId $EffectiveServiceId -Token $RenderToken -Limit 5)
        foreach ($d in $recent) {
            if ($d.CommitId -eq $HeadFull) {
                $targetDeployId = $d.Id
                break
            }
        }
        if ([string]::IsNullOrWhiteSpace($targetDeployId)) {
            Write-Host ("      autoDeploy not detected yet; triggering deploy for {0}..." -f $HeadShort)
            $created = Start-RenderDeploy -SvcId $EffectiveServiceId -Token $RenderToken -CommitSha $HeadFull
            $targetDeployId = $created.Id
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($targetDeployId) -and -not $NoWait) {
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        $lastStatus = ''
        while ((Get-Date) -lt $deadline) {
            $recent = @(Get-RenderDeploys -SvcId $EffectiveServiceId -Token $RenderToken -Limit 5)
            $match = $null
            foreach ($d in $recent) {
                if ($d.Id -eq $targetDeployId) {
                    $match = $d
                    break
                }
            }
            if ($null -ne $match) {
                if ($match.Status -ne $lastStatus) {
                    $lastStatus = $match.Status
                    Write-Host ("      Deploy {0}: {1}" -f $targetDeployId, $lastStatus)
                }
                if ($lastStatus -eq 'live') {
                    Write-Host '      Render deploy is LIVE.' -ForegroundColor Green
                    break
                }
                if ($lastStatus -in @('build_failed', 'update_failed', 'canceled', 'deactivated')) {
                    Write-Error "Render deploy $targetDeployId failed with status '$lastStatus'."
                    exit 1
                }
            }
            Start-Sleep -Seconds 10
        }
        if ($lastStatus -ne 'live') {
            Write-Warning "Timed out after ${TimeoutSec}s waiting for Render deploy $targetDeployId (last status: $lastStatus)."
        }
    }
}

# -- 8. Post-Deploy Live Health Check --
Write-Host '[6/6] Verifying live health endpoint...' -ForegroundColor Yellow
$finalHealth = $null
for ($attempt = 1; $attempt -le 3; $attempt++) {
    $finalHealth = Test-LiveHealth -BaseUrl $LiveUrl
    if ($finalHealth.Ok) { break }
    if ($attempt -lt 3) { Start-Sleep -Seconds 5 }
}

$healthSummary = if ($finalHealth.Ok) {
    "OK (HTTP $($finalHealth.StatusCode), $($finalHealth.ElapsedMs)ms)"
} else {
    "WARN (HTTP $($finalHealth.StatusCode): $($finalHealth.Detail))"
}

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  DEPLOY SUMMARY' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ("  Commit      : {0}" -f $HeadShort)
Write-Host ("  Branch      : {0}" -f $Branch)
Write-Host ("  Service     : {0}" -f $EffectiveServiceId)
Write-Host ("  Live URL    : {0}" -f $finalHealth.Endpoint)
Write-Host ("  Health      : {0}" -f $healthSummary)
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

if (-not $finalHealth.Ok -and ($DidPush -or $Retry)) {
    exit 1
}
exit 0

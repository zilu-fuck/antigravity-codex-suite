[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$SpecFile,

    [Parameter(Mandatory = $true)]
    [string]$SummaryFile,

    [string]$WorkDir = (Get-Location).Path,

    [ValidateSet("read-only", "workspace-write", "danger-full-access")]
    [string]$Sandbox = "workspace-write",

    [string]$Model = "",

    [ValidateSet("", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")]
    [string]$ReasoningEffort = "",

    [switch]$ResumeLast,

    [switch]$SkipGitCheck,

    [string[]]$Image = @()
)

$ErrorActionPreference = "Stop"

# Ensure clean UTF-8 (no BOM) for both stdin piping to native binaries and console output
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8NoBom
[Console]::InputEncoding  = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom

# 1. Resolve Codex CLI executable
$codexExe = $null
$cmd = Get-Command codex -ErrorAction SilentlyContinue
if ($cmd) {
    $codexExe = $cmd.Source
}
if (-not $codexExe) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "Programs\OpenAI\Codex\bin\codex.exe"),
        (Join-Path $HOME ".codex\packages\standalone\current\bin\codex.exe"),
        (Join-Path $env:APPDATA "npm\codex.cmd")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            $codexExe = $candidate
            break
        }
    }
}
if (-not $codexExe) {
    Write-Error "[CODEX-WORKER] Could not locate codex executable. Ensure OpenAI Codex CLI is installed."
    exit 127
}

# 2. Validate paths and ensure output directory exists
$WorkDir     = [System.IO.Path]::GetFullPath($WorkDir)
$SpecFile    = [System.IO.Path]::GetFullPath($SpecFile)
$SummaryFile = [System.IO.Path]::GetFullPath($SummaryFile)

if (-not (Test-Path -LiteralPath $WorkDir -PathType Container)) {
    Write-Error "[CODEX-WORKER] WorkDir does not exist: $WorkDir"
    exit 2
}
if (-not (Test-Path -LiteralPath $SpecFile -PathType Leaf)) {
    Write-Error "[CODEX-WORKER] SpecFile does not exist: $SpecFile"
    exit 2
}

$summaryDir = Split-Path -Parent $SummaryFile
if ($summaryDir -and -not (Test-Path -LiteralPath $summaryDir)) {
    New-Item -ItemType Directory -Path $summaryDir -Force | Out-Null
}

# Remove stale summary file from any prior run so we never read outdated output on failure
if (Test-Path -LiteralPath $SummaryFile) {
    Remove-Item -LiteralPath $SummaryFile -Force
}

# 3. Auto-register .codex-tasks/ in local .git/info/exclude so task files never dirty git status
$gitDir = Join-Path $WorkDir ".git"
if (Test-Path -LiteralPath $gitDir -PathType Container) {
    $excludeFile = Join-Path $gitDir "info\exclude"
    if (Test-Path -LiteralPath $excludeFile -PathType Leaf) {
        $existing = Get-Content -LiteralPath $excludeFile -Encoding UTF8 -ErrorAction SilentlyContinue
        if ($existing -notcontains ".codex-tasks/") {
            Add-Content -LiteralPath $excludeFile -Value "`n# Antigravity codex-worker task artifacts`n.codex-tasks/" -Encoding UTF8
        }
    }
}

# 4. Build codex exec argument list
$codexArgs = @(
    "exec",
    "--cd", $WorkDir,
    "--sandbox", $Sandbox,
    "--color", "never"
)

if ($ResumeLast) {
    $codexArgs += @("resume", "--last")
}

if ($SkipGitCheck) {
    $codexArgs += "--skip-git-repo-check"
}
if ($Model -ne "") {
    $codexArgs += @("--model", $Model)
}
if ($ReasoningEffort -ne "") {
    $codexArgs += @("-c", "model_reasoning_effort=`"$ReasoningEffort`"")
}
foreach ($img in $Image) {
    if ($img) {
        $codexArgs += @("--image", ([System.IO.Path]::GetFullPath($img)))
    }
}

$codexArgs += @("--output-last-message", $SummaryFile, "-")

$specContent = Get-Content -LiteralPath $SpecFile -Raw -Encoding UTF8
if ([string]::IsNullOrWhiteSpace($specContent)) {
    Write-Error "[CODEX-WORKER] SpecFile is empty: $SpecFile"
    exit 2
}

function Get-AntigravityConversationTitle([string]$conversationId) {
    $address = ([string]$env:ANTIGRAVITY_LS_ADDRESS).Trim()
    $csrfToken = ([string]$env:ANTIGRAVITY_CSRF_TOKEN).Trim()
    if (-not ($conversationId -and $address -and $csrfToken)) {
        return $null
    }

    # Use a separate process so even a stalled response body can be cut off on Windows PowerShell.
    $query = @'
    try {
        $utf8 = [System.Text.UTF8Encoding]::new($false)
        [Console]::OutputEncoding = $utf8
        $ProgressPreference = 'SilentlyContinue'
        $WarningPreference = 'SilentlyContinue'
        $body = ConvertTo-Json -InputObject @{ conversationId = $env:ANTIGRAVITY_CONVERSATION_ID } -Compress
        $request = @{
            Uri = "http://$env:ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/GetConversation"
            Method = 'Post'
            ContentType = 'application/json'
            Headers = @{ 'Connect-Protocol-Version' = '1'; 'x-antigravity-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN }
            Body = $utf8.GetBytes($body)
            MaximumRedirection = 0
            UseBasicParsing = $true
            ErrorAction = 'Stop'
        }
        if ($PSVersionTable.PSEdition -eq 'Core') {
            $request.NoProxy = $true
        } else {
            [System.Net.WebRequest]::DefaultWebProxy = $null
            [System.Net.ServicePointManager]::Expect100Continue = $false
        }
        $response = Invoke-RestMethod -TimeoutSec 1 @request
        foreach ($candidate in @(
            $response.conversation.annotations.title,
            $response.annotations.title,
            $response.conversation.title,
            $response.title,
            $response.conversation.state.summary,
            $response.state.summary
        )) {
            if ($candidate -is [string] -and -not [string]::IsNullOrWhiteSpace($candidate)) {
                $title = ($candidate -replace '\s+', ' ').Trim()
                # Count surrogate pairs as single characters so truncation leaves valid Unicode.
                [Console]::Write([regex]::Match($title, '^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|.){1,160}').Value.TrimEnd())
                break
            }
        }
    }
    catch {
        exit 1
    }
'@

    $lookup = $null
    try {
        $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
        $shellName = if ($PSVersionTable.PSEdition -eq 'Desktop') { 'powershell.exe' } elseif ($IsWindows) { 'pwsh.exe' } else { 'pwsh' }
        $startInfo.FileName = Join-Path $PSHOME $shellName
        $encodedQuery = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($query))
        $startInfo.Arguments = "-NoProfile -NonInteractive -EncodedCommand $encodedQuery"
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $startInfo.RedirectStandardOutput = $true
        $startInfo.StandardOutputEncoding = $utf8NoBom
        $startInfo.EnvironmentVariables['ANTIGRAVITY_CONVERSATION_ID'] = $conversationId
        $startInfo.EnvironmentVariables['ANTIGRAVITY_LS_ADDRESS'] = $address
        $startInfo.EnvironmentVariables['ANTIGRAVITY_CSRF_TOKEN'] = $csrfToken

        $deadline = [System.Diagnostics.Stopwatch]::StartNew()
        $lookup = [System.Diagnostics.Process]::Start($startInfo)
        if (-not $lookup.WaitForExit([Math]::Max(0, 1000 - $deadline.ElapsedMilliseconds))) {
            $lookup.Kill()
            return $null
        }
        $title = $lookup.StandardOutput.ReadToEnd()
        if ($lookup.ExitCode -eq 0 -and $title) {
            return $title
        }
    }
    catch {
        return $null
    }
    finally {
        if ($lookup) {
            $lookup.Dispose()
        }
    }
    return $null
}

$summaryStem = [System.IO.Path]::GetFileNameWithoutExtension($SummaryFile)
$taskId = $summaryStem -creplace '-summary$', ''
if (-not $taskId) {
    $taskId = [System.IO.Path]::GetFileNameWithoutExtension($SpecFile) -creplace '-spec$', ''
}
$logFile = Join-Path $summaryDir "$taskId-run.log"
$metaFile = Join-Path $summaryDir "$taskId.meta.json"
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME ".codex" }
$globalRunsDir = Join-Path (Join-Path $codexHome "codex-monitor") "runs"
$globalRunsDir = [System.IO.Path]::GetFullPath($globalRunsDir)
New-Item -ItemType Directory -Path $globalRunsDir -Force | Out-Null
if (Test-Path -LiteralPath $logFile) {
    Remove-Item -LiteralPath $logFile -Force
}

$conversationId = ([string]$env:ANTIGRAVITY_CONVERSATION_ID).Trim()
$projectId = ([string]$env:ANTIGRAVITY_PROJECT_ID).Trim()
$conversationTitle = Get-AntigravityConversationTitle $conversationId

$startedAt = [DateTime]::UtcNow
$timestampFormat = "yyyy-MM-ddTHH:mm:ss.fffZ"
$invariantCulture = [System.Globalization.CultureInfo]::InvariantCulture
$safeTaskId = $taskId -creplace '[^a-zA-Z0-9._-]', '_'
$runId = "$($startedAt.ToString('yyyyMMddTHHmmssfffZ', $invariantCulture))-$PID-$safeTaskId"
$globalMetaFile = Join-Path $globalRunsDir "$runId.json"
$runMetadata = [ordered]@{
    runId = $runId
    taskId = $taskId
    sessionId = $null
    antigravityConversationId = if ($conversationId) { $conversationId } else { $null }
    antigravityProjectId = if ($projectId) { $projectId } else { $null }
    antigravityConversationTitle = $conversationTitle
    workDir = $WorkDir
    specFile = $SpecFile
    summaryFile = $SummaryFile
    logFile = $logFile
    metaFile = $metaFile
    sandbox = $Sandbox
    model = $Model
    reasoningEffort = $ReasoningEffort
    resumeLast = [bool]$ResumeLast
    pid = $PID
    status = "running"
    exitCode = $null
    startedAt = $startedAt.ToString($timestampFormat, $invariantCulture)
    finishedAt = $null
    durationMs = $null
}

function Write-RunMetadata {
    $json = ConvertTo-Json -InputObject $runMetadata
    $writeError = $null
    foreach ($path in @($metaFile, $globalMetaFile)) {
        # Publish a complete JSON document to polling readers.
        $tempPath = Join-Path ([System.IO.Path]::GetDirectoryName($path)) ([System.IO.Path]::GetRandomFileName())
        try {
            [System.IO.File]::WriteAllText($tempPath, $json, $utf8NoBom)
            if ([System.IO.File]::Exists($path)) {
                [System.IO.File]::Replace($tempPath, $path, [NullString]::Value)
            } else {
                [System.IO.File]::Move($tempPath, $path)
            }
        }
        catch {
            $writeError = $_
        }
        finally {
            if ([System.IO.File]::Exists($tempPath)) {
                [System.IO.File]::Delete($tempPath)
            }
        }
    }
    if ($writeError) {
        throw $writeError
    }
}

function Remove-OldRunMetadata {
    $entries = @(Get-ChildItem -LiteralPath $globalRunsDir -Filter '*.json' -File | Sort-Object Name)
    $excess = $entries.Count - 100
    foreach ($entry in $entries) {
        if ($excess -le 0) {
            break
        }
        try {
            $metadata = [System.IO.File]::ReadAllText($entry.FullName) | ConvertFrom-Json
        }
        catch {
            continue
        }
        if ($metadata.status -in @("completed", "failed")) {
            [System.IO.File]::Delete($entry.FullName)
            $excess--
        }
    }
}

function Write-LogLine([string]$line) {
    [Console]::Out.WriteLine($line)
    $logWriter.WriteLine($line)
}

$exitCode = 1
$prevErrorAction = $ErrorActionPreference
$logWriter = $null
$locationPushed = $false
try {
    $logWriter = [System.IO.StreamWriter]::new($logFile, $false, $utf8NoBom)
    $logWriter.AutoFlush = $true
    Write-RunMetadata

    Write-LogLine "[CODEX-WORKER] Binary  : $codexExe"
    Write-LogLine "[CODEX-WORKER] WorkDir : $WorkDir"
    Write-LogLine "[CODEX-WORKER] Sandbox : $Sandbox | ResumeLast: $ResumeLast | Model: $(if ($Model) { $Model } else { '(default)' }) | Effort: $(if ($ReasoningEffort) { $ReasoningEffort } else { '(default)' })"
    Write-LogLine "[CODEX-WORKER] Spec    : $SpecFile"
    Write-LogLine "[CODEX-WORKER] Summary : $SummaryFile"
    Write-LogLine "[CODEX-WORKER] RunId   : $runId"
    Write-LogLine "[CODEX-WORKER] Log     : $logFile"
    Write-LogLine "------------------------------------------------------------"

    Push-Location -LiteralPath $WorkDir
    $locationPushed = $true
    # Windows PowerShell wraps redirected native stderr in ErrorRecord objects.
    $ErrorActionPreference = "Continue"
    $PSNativeCommandUseErrorActionPreference = $false
    # A command that cannot start may leave the previous native exit code in place.
    $global:LASTEXITCODE = $exitCode
    $specContent | & $codexExe @codexArgs 2>&1 | ForEach-Object {
        $text = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.ToString() } else { [string]$_ }
        Write-LogLine $text
        if (-not $runMetadata.sessionId -and $text -imatch '^session id:[ \t]*([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b') {
            $runMetadata.sessionId = $Matches[1]
            try {
                Write-RunMetadata
            }
            catch {
                # Non-fatal: finalization or log head read still recovers sessionId.
            }
        }
    }
    $exitCode = $global:LASTEXITCODE

    Write-LogLine "------------------------------------------------------------"
    if ($exitCode -ne 0) {
        Write-LogLine "[CODEX-WORKER] Codex exited with non-zero code: $exitCode"
    } elseif (-not (Test-Path -LiteralPath $SummaryFile -PathType Leaf)) {
        $warningMessage = "[CODEX-WORKER] Codex exited 0, but SummaryFile was not created at: $SummaryFile"
        Write-Warning $warningMessage
        $logWriter.WriteLine("WARNING: $warningMessage")
    } else {
        Write-LogLine "[CODEX-WORKER] Completed successfully. Final summary saved to: $SummaryFile"
    }
}
finally {
    $ErrorActionPreference = $prevErrorAction
    try {
        if ($logWriter) {
            $logWriter.Dispose()
        }
    }
    finally {
        if ($locationPushed) {
            Pop-Location
        }
        $finishedAt = [DateTime]::UtcNow
        $runMetadata.status = if ($exitCode -eq 0) { "completed" } else { "failed" }
        $runMetadata.exitCode = $exitCode
        $runMetadata.finishedAt = $finishedAt.ToString($timestampFormat, $invariantCulture)
        $runMetadata.durationMs = [long][Math]::Max(0, ($finishedAt - $startedAt).TotalMilliseconds)
        try {
            Write-RunMetadata
            Remove-OldRunMetadata
        }
        catch {
            Write-Warning "[CODEX-WORKER] Could not finalize run telemetry: $_"
        }
    }
}
exit $exitCode

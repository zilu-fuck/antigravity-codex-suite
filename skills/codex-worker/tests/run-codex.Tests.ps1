$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

function Assert-True([bool]$condition, [string]$message) {
    if (-not $condition) {
        throw $message
    }
}

$launcher = Join-Path (Split-Path -Parent $PSScriptRoot) "scripts\run-codex.ps1"
$hostExe = Join-Path $PSHOME $(if ($PSVersionTable.PSEdition -eq "Desktop") { "powershell.exe" } else { "pwsh.exe" })
$tempParent = (Resolve-Path -LiteralPath ([System.IO.Path]::GetTempPath())).ProviderPath.TrimEnd('\')
$testRoot = Join-Path $tempParent "codex-worker test $([guid]::NewGuid())"
$originalPath = $env:PATH
$originalCodexHome = $env:CODEX_HOME
$originalMockExit = $env:MOCK_CODEX_EXIT
$originalAntigravityEnv = @{}
foreach ($name in @('ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_PROJECT_ID', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN')) {
    $originalAntigravityEnv[$name] = [Environment]::GetEnvironmentVariable($name)
}
$testExit = 0

New-Item -ItemType Directory -Path $testRoot | Out-Null
try {
    $workDir = Join-Path $testRoot "repo"
    $mockBin = Join-Path $testRoot "bin"
    $env:CODEX_HOME = Join-Path $testRoot "codex-home"
    $env:PATH = "$mockBin;$originalPath"
    $env:ANTIGRAVITY_LS_ADDRESS = $null
    $env:ANTIGRAVITY_CSRF_TOKEN = $null
    $taskDir = Join-Path $workDir ".codex-tasks"
    $globalRuns = Join-Path $env:CODEX_HOME "codex-monitor\runs"
    New-Item -ItemType Directory -Path $mockBin, $taskDir, $globalRuns -Force | Out-Null

    & git -C $workDir init --quiet
    Assert-True ($LASTEXITCODE -eq 0) "Could not initialize the temporary Git repo."
    $tree = & git -C $workDir write-tree
    Assert-True ($LASTEXITCODE -eq 0) "Could not write the empty Git tree."
    $commit = & git -C $workDir -c user.name=Test -c user.email=test@example.invalid -c commit.gpgSign=false commit-tree $tree -m "Test baseline"
    Assert-True ($LASTEXITCODE -eq 0) "Could not create the temporary baseline commit."
    & git -C $workDir update-ref HEAD $commit
    Assert-True ($LASTEXITCODE -eq 0) "Could not set HEAD to the temporary baseline commit."

    Set-Content -Encoding ASCII -LiteralPath (Join-Path $mockBin "codex.cmd") -Value @'
@echo off
setlocal
:findSummary
if "%~1"=="" exit /b 2
if "%~1"=="--output-last-message" goto invoke
shift /1
goto findSummary
:invoke
set "MOCK_CODEX_SUMMARY=%~2"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0mock-codex.ps1"
exit /b %ERRORLEVEL%
'@
    Set-Content -Encoding ASCII -LiteralPath (Join-Path $mockBin "mock-codex.ps1") -Value @'
$ErrorActionPreference = "Stop"
$summary = $env:MOCK_CODEX_SUMMARY
if (-not $summary -or [Console]::In.ReadToEnd().Trim() -cne "Telemetry test spec") {
    throw "The mock did not receive its spec and summary arguments."
}
$taskId = [System.IO.Path]::GetFileNameWithoutExtension($summary) -creplace '-summary$', ''
$meta = Join-Path (Split-Path -Parent $summary) "$taskId.meta.json"
$runningJson = Get-Content -Raw -Encoding UTF8 -LiteralPath $meta
$running = $runningJson | ConvertFrom-Json
$index = Join-Path $env:CODEX_HOME "codex-monitor\runs\$($running.runId).json"
if ($running.status -ne "running" -or $null -ne $running.exitCode -or
    $null -ne $running.finishedAt -or $null -ne $running.durationMs -or
    (Get-Content -Raw -Encoding UTF8 -LiteralPath $index) -cne $runningJson) {
    throw "Both metadata files should describe a running job before Codex exits."
}

[Console]::Out.WriteLine("session id: 01999999-9999-7999-8999-999999999999")
[Console]::Out.WriteLine("mock stdout")
[Console]::Error.WriteLine("mock stderr")
$deadline = [DateTime]::UtcNow.AddSeconds(5)
do {
    $log = Get-Content -Raw -Encoding UTF8 -LiteralPath $running.logFile
    $liveMeta = Get-Content -Raw -Encoding UTF8 -LiteralPath $meta | ConvertFrom-Json
    if ($log -match 'mock stdout' -and $log -match 'mock stderr' -and $liveMeta.sessionId -eq "01999999-9999-7999-8999-999999999999") {
        [Console]::Out.WriteLine("mock live telemetry verified")
        if ($env:MOCK_CODEX_EXIT -eq "0" -and $taskId -ne "001-no-summary") {
            Set-Content -Encoding ASCII -LiteralPath $summary -Value "mock summary"
        }
        exit ([int]$env:MOCK_CODEX_EXIT)
    }
    Start-Sleep -Milliseconds 25
} while ([DateTime]::UtcNow -lt $deadline)
throw "Codex output or live sessionId was not visible while the mock was still running."
'@

    # Fill the index so the oldest finished entry must yield to a new run.
    $oldRunning = Join-Path $globalRuns "20000101T000000000Z-1-running.json"
    $oldFinished = Join-Path $globalRuns "20000102T000000000Z-1-finished.json"
    Set-Content -LiteralPath $oldRunning -Encoding ASCII -Value '{"status":"running"}'
    Set-Content -LiteralPath $oldFinished -Encoding ASCII -Value '{"status":"completed"}'
    foreach ($number in 2..99) {
        $entryName = "20000103T000000000Z-{0:D3}-finished.json" -f $number
        Set-Content -LiteralPath (Join-Path $globalRuns $entryName) -Encoding ASCII -Value '{"status":"failed"}'
    }

    $cases = @(
        @{
            TaskId = "001-auth"
            ExitCode = 0
            Footer = "Completed successfully"
            HasSummary = $true
            ConversationId = "conversation-002"
            ProjectId = "project-002"
        }
        @{ TaskId = "001-auth-rework-1"; ExitCode = 1; Footer = "Codex exited with non-zero code: 1"; HasSummary = $false }
        @{ TaskId = "001-auth-rework-2"; ExitCode = 23; Footer = "Codex exited with non-zero code: 23"; HasSummary = $false; BlankIds = $true }
        @{ TaskId = "001-no-summary"; ExitCode = 0; Footer = "SummaryFile was not created"; HasSummary = $false }
    )
    foreach ($case in $cases) {
        $expectedExit = $case.ExitCode
        $env:MOCK_CODEX_EXIT = [string]$expectedExit
        $env:ANTIGRAVITY_CONVERSATION_ID = $null
        $env:ANTIGRAVITY_PROJECT_ID = $null
        if ($case.ConversationId) {
            $env:ANTIGRAVITY_CONVERSATION_ID = " `t$($case.ConversationId) `r`n"
            $env:ANTIGRAVITY_PROJECT_ID = "`t$($case.ProjectId)  "
        } elseif ($case.BlankIds) {
            $env:ANTIGRAVITY_CONVERSATION_ID = " `t `r`n"
            $env:ANTIGRAVITY_PROJECT_ID = "`t  "
        }
        $taskId = $case.TaskId
        $specFile = Join-Path $taskDir "$taskId-spec.md"
        $summaryFile = Join-Path $taskDir "$taskId-summary.md"
        $logFile = Join-Path $taskDir "$taskId-run.log"
        $metaFile = Join-Path $taskDir "$taskId.meta.json"
        Set-Content -Encoding ASCII -LiteralPath $specFile -Value "Telemetry test spec"
        Set-Content -Encoding ASCII -LiteralPath $logFile -Value "stale log line"

        $console = & $hostExe -NoProfile -ExecutionPolicy Bypass -File $launcher -WorkDir $workDir -SpecFile $specFile -SummaryFile $summaryFile | Out-String
        $actualExit = $LASTEXITCODE
        Assert-True ($actualExit -eq $expectedExit) "Expected exit $expectedExit but got ${actualExit}.`n$console"

        $log = Get-Content -Raw -Encoding UTF8 -LiteralPath $logFile
        Assert-True ($log -notmatch 'stale log line') "The log retained output from a previous run."
        foreach ($line in @("[CODEX-WORKER] RunId", "[CODEX-WORKER] Log", "mock stdout", "mock stderr", "mock live telemetry verified", $case.Footer)) {
            Assert-True ($log.Contains($line) -and $console.Contains($line)) "Missing '$line' in the log or console.`n$console"
        }
        Assert-True ((Test-Path -LiteralPath $summaryFile -PathType Leaf) -eq $case.HasSummary) "Unexpected summary file state for $taskId."
        if ($case.HasSummary) {
            Assert-True ((Get-Content -Raw -LiteralPath $summaryFile).Trim() -eq "mock summary") "The mock summary was not saved."
        }

        $json = Get-Content -Raw -Encoding UTF8 -LiteralPath $metaFile
        $metadata = $json | ConvertFrom-Json
        $expectedStatus = if ($expectedExit -eq 0) { "completed" } else { "failed" }
        Assert-True ($metadata.status -eq $expectedStatus -and $metadata.exitCode -eq $expectedExit) "Incorrect final status or exit code for $taskId."
        Assert-True ($null -ne $metadata.durationMs -and $metadata.durationMs -ge 0 -and $null -ne $metadata.finishedAt) "Missing or invalid timing for $taskId."
        Assert-True ($metadata.taskId -eq $taskId -and $metadata.logFile -eq $logFile -and $metadata.metaFile -eq $metaFile) "Incorrect metadata paths for $taskId."
        Assert-True ($metadata.sessionId -eq "01999999-9999-7999-8999-999999999999") "Missing or incorrect persisted sessionId for $taskId."
        $expectedAttribution = @{
            antigravityConversationId = $case.ConversationId
            antigravityProjectId = $case.ProjectId
            antigravityConversationTitle = $null
        }
        foreach ($field in $expectedAttribution.GetEnumerator()) {
            $property = $metadata.PSObject.Properties[$field.Key]
            Assert-True ($null -ne $property -and $field.Value -ceq $property.Value) "Missing or incorrect $($field.Key) for $taskId."
        }
        $globalMeta = Join-Path $globalRuns "$($metadata.runId).json"
        Assert-True ((Get-Content -Raw -Encoding UTF8 -LiteralPath $globalMeta) -ceq $json) "Global and local metadata differ for $taskId."
        foreach ($file in @($metaFile, $globalMeta)) {
            $bytes = [System.IO.File]::ReadAllBytes($file)
            Assert-True ($bytes[0] -eq 0x7B) "Metadata in $file should use UTF-8 without a BOM."
        }
        Write-Host "PASS: $taskId is $expectedStatus (exit $expectedExit) with live logs and conversation metadata."
    }

    $exclude = Get-Content -LiteralPath (Join-Path $workDir ".git\info\exclude")
    Assert-True ($exclude -contains ".codex-tasks/") "The launcher did not register .codex-tasks/ in .git/info/exclude."
    Assert-True ((Test-Path -LiteralPath $oldRunning) -and -not (Test-Path -LiteralPath $oldFinished)) "Pruning did not retain running entries and remove the oldest finished entry."
    Assert-True (@(Get-ChildItem -LiteralPath $globalRuns -Filter '*.json' -File).Count -eq 100) "The pruned index should contain 100 entries."
    Write-Host "PASS: Git exclude and global index retention."
}
catch {
    [Console]::Error.WriteLine("FAIL: $_")
    $testExit = 1
}
finally {
    $env:PATH = $originalPath
    $env:CODEX_HOME = $originalCodexHome
    $env:MOCK_CODEX_EXIT = $originalMockExit
    foreach ($variable in $originalAntigravityEnv.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($variable.Key, $variable.Value)
    }
    $resolvedTestRoot = (Resolve-Path -LiteralPath $testRoot).ProviderPath
    if ($resolvedTestRoot -ne $testRoot -or (Split-Path -Parent $resolvedTestRoot) -ne $tempParent) {
        throw "Unexpected temporary test path: $resolvedTestRoot"
    }
    Remove-Item -LiteralPath $resolvedTestRoot -Recurse -Force
}
exit $testExit

[CmdletBinding()]
param(
    [string]$SkillTarget = (Join-Path $HOME '.gemini\config\skills\codex-worker'),
    [string]$PluginTarget = (Join-Path $HOME '.gemini\config\plugins\codex-monitor'),
    [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$SkillSource = Join-Path $RepoRoot 'skills\codex-worker'
$PluginSource = Join-Path $RepoRoot 'plugins\codex-monitor'

if (-not (Test-Path $SkillSource)) {
    throw "Skill source directory not found: $SkillSource"
}
if (-not (Test-Path $PluginSource)) {
    throw "Plugin source directory not found: $PluginSource"
}

Write-Host "Installing codex-worker skill to $SkillTarget ..."
$ResolvedSkillTarget = [System.IO.Path]::GetFullPath($SkillTarget)
New-Item -ItemType Directory -Path $ResolvedSkillTarget -Force | Out-Null

$SkillFiles = Get-ChildItem -Path $SkillSource -Recurse -File | Where-Object {
    $_.FullName -notmatch '[\\/](\.git|\.codex-tasks)([\\/]|$)'
}
foreach ($File in $SkillFiles) {
    $RelativePath = $File.FullName.Substring($SkillSource.Length).TrimStart('\', '/')
    $Destination = Join-Path $ResolvedSkillTarget $RelativePath
    $DestinationDir = Split-Path -Parent $Destination
    if (-not (Test-Path $DestinationDir)) {
        New-Item -ItemType Directory -Path $DestinationDir -Force | Out-Null
    }
    Copy-Item -LiteralPath $File.FullName -Destination $Destination -Force
}

$ResolvedPluginTarget = [System.IO.Path]::GetFullPath($PluginTarget)
Write-Host "Installing codex-monitor plugin to $ResolvedPluginTarget ..."

Push-Location $PluginSource
try {
    if (-not $SkipBuild) {
        if (-not (Test-Path (Join-Path $PluginSource 'node_modules'))) {
            Write-Host 'Running npm ci in plugins/codex-monitor ...'
            & npm ci
            if ($LASTEXITCODE -ne 0) {
                throw "npm ci failed with exit code $LASTEXITCODE"
            }
        }

        Write-Host 'Building plugins/codex-monitor ...'
        & npm run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build failed with exit code $LASTEXITCODE"
        }
    }

    & node 'scripts/install-plugin.mjs' --target $ResolvedPluginTarget
    if ($LASTEXITCODE -ne 0) {
        throw "install-plugin.mjs failed with exit code $LASTEXITCODE"
    }
}
finally {
    Pop-Location
}

Write-Host ''
Write-Host 'Antigravity Codex Suite installed successfully:'
Write-Host "  - Skill : $ResolvedSkillTarget"
Write-Host "  - Plugin: $ResolvedPluginTarget"
Write-Host 'Next step: reload plugins / MCP servers in Google Antigravity to activate Codex Monitor.'

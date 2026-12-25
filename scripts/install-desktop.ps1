# Install a built, versioned snapshot. Desktop hooks must never run files from a checkout being edited.
param([string]$InstallDirectory = (Join-Path $env:LOCALAPPDATA 'VisualChangeReviewDesktop'))
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe).Source
$codex = (Get-Command codex.exe).Source
$manifest = Get-Content -Raw -LiteralPath "$root\plugin\.codex-plugin\plugin.json" | ConvertFrom-Json
$homeDir = [IO.Path]::GetFullPath($InstallDirectory)
$runtime = Join-Path $homeDir ("runtime-" + $manifest.version + "-" + [guid]::NewGuid().ToString("N").Substring(0,8))
$market = Join-Path $homeDir 'marketplace'
function Write-VcrJson($file, $object) {
    [IO.File]::WriteAllText($file, ($object | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))
}
function Copy-VcrFile($relative, $base) {
    $destination = Join-Path $base $relative
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
    Copy-Item -LiteralPath (Join-Path $root $relative) -Destination $destination
}
if ([int](& $node -p "process.versions.node.split('.')[0]") -lt 24) { throw 'Use Node 24 or later.' }
Push-Location $root
try {
    npm.cmd run build
    if ($LASTEXITCODE) { throw 'Build failed.' }
    foreach ($file in 'package.json','package-lock.json','fixtures\checkout-app\package.json') {
        Copy-VcrFile $file $runtime
    }
    foreach ($pkg in Get-ChildItem -Directory -LiteralPath "$root\packages") {
        Copy-VcrFile "packages\$($pkg.Name)\package.json" $runtime
        $dest = "$runtime\packages\$($pkg.Name)\dist"
        New-Item -ItemType Directory -Force -Path $dest | Out-Null
        Get-ChildItem -File -LiteralPath "$($pkg.FullName)\dist" |
            Where-Object { $_.Name -match '\.(js|html)$' -and $_.Name -notmatch '\.test\.js$' } |
            Copy-Item -Destination $dest
    }
    foreach ($file in 'amirror-cli.mjs','viewer.mjs','live-ask.mjs','live-frame.html','live-proxy.mjs','live-ui.html','porcelain.css','postai-preview.mjs','pr-card.mjs','shadow-preview.mjs','source-edits.mjs') {
        Copy-VcrFile "scripts\$file" $runtime
    }
    Copy-VcrFile 'packages\isolation\native\VcrAppContainerRunner.cs' $runtime
    Set-Location -LiteralPath $runtime
    # The live preview and source editor import esbuild at runtime.
    npm.cmd ci --ignore-scripts --include=dev --prefer-offline --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Runtime dependency installation failed.' }
    & $node --input-type=module -e "import '@vcr/service'; import '@modelcontextprotocol/sdk/server/index.js'; import { chromium } from 'playwright'; await (await chromium.launch()).close()"
    if ($LASTEXITCODE) { throw 'Runtime preflight failed. Check Playwright Chromium.' }
    Set-Location -LiteralPath $root
    Copy-VcrFile '.agents\plugins\marketplace.json' $market
    Copy-VcrFile 'plugin\skills\visual-change-review\SKILL.md' $market
    $mcp = Get-Content -Raw -LiteralPath "$root\plugin\.mcp.json" | ConvertFrom-Json
    $server = $mcp.mcpServers.visual_change_review
    $server.command = $node
    $server.args = @("$runtime\packages\mcp-adapter\dist\server.js")
    $server.cwd = $runtime
    foreach ($event in $manifest.hooks.hooks.PSObject.Properties) {
        $command = $event.Value[0].hooks[0]
        $command.command = 'node "' + $runtime + '\packages\mcp-adapter\dist\hook-cli.js" ' + $event.Name
    }
    New-Item -ItemType Directory -Force -Path "$market\plugin\.codex-plugin" | Out-Null
    Write-VcrJson "$market\plugin\.mcp.json" $mcp
    Write-VcrJson "$market\plugin\.codex-plugin\plugin.json" $manifest
    Write-VcrJson "$market\plugin\plugin.json" $manifest
    Write-VcrJson "$market\plugin\hooks.json" $manifest.hooks
    & $codex plugin marketplace add $market --json
    if ($LASTEXITCODE) { throw 'Marketplace registration failed.' }
    & $codex plugin add 'visual-change-review@vcr-local' --json
    if ($LASTEXITCODE) { throw 'Installation failed.' }
    & $codex plugin list --marketplace vcr-local --json
    if ($LASTEXITCODE) { throw 'Installation check failed.' }
} finally {
    Pop-Location
}

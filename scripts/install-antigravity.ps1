# Install AMirror as a native Antigravity plugin under ~/.gemini/config/plugins/amirror
param(
    [string]$PluginDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\amirror'),
    [switch]$Snapshot,
    [switch]$NoHooks,
    [string]$SnapshotRoot = (Join-Path $env:LOCALAPPDATA 'AMirrorAntigravity'),
    [ValidateSet('agy', 'codex', 'auto')]
    [string]$Provider = 'agy'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe).Source
if ([int](& $node -p "process.versions.node.split('.')[0]") -lt 24) {
    throw 'Use Node 24 or later.'
}

function Write-Utf8NoBom($path, $text) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
    [IO.File]::WriteAllText($path, $text, [Text.UTF8Encoding]::new($false))
}

function Write-VcrJson($path, $obj) {
    Write-Utf8NoBom $path ($obj | ConvertTo-Json -Depth 20)
}

function Copy-VcrFile($relative, $base) {
    $destination = Join-Path $base $relative
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
    Copy-Item -LiteralPath (Join-Path $root $relative) -Destination $destination -Force
}

Push-Location $root
try {
    npm.cmd run build
    if ($LASTEXITCODE) { throw 'Build failed.' }

    $runtimeDir = $root
    if ($Snapshot) {
        $runtimeDir = Join-Path $SnapshotRoot ('runtime-0.6.0-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
        foreach ($file in 'package.json', 'package-lock.json', 'fixtures\checkout-app\package.json') {
            Copy-VcrFile $file $runtimeDir
        }
        foreach ($pkg in Get-ChildItem -Directory -LiteralPath "$root\packages") {
            Copy-VcrFile "packages\$($pkg.Name)\package.json" $runtimeDir
            $dest = "$runtimeDir\packages\$($pkg.Name)\dist"
            New-Item -ItemType Directory -Force -Path $dest | Out-Null
            Get-ChildItem -File -LiteralPath "$($pkg.FullName)\dist" |
                Where-Object { $_.Name -match '\.(js|html)$' -and $_.Name -notmatch '\.test\.js$' } |
                Copy-Item -Destination $dest -Force
        }
        foreach ($scriptFile in 'viewer.mjs', 'live-ask.mjs', 'live-proxy.mjs', 'live-ui.html', 'porcelain.css', 'live-frame.html', 'source-edits.mjs', 'shadow-preview.mjs', 'postai-preview.mjs', 'pr-card.mjs', 'amirror-cli.mjs') {
            if (Test-Path -LiteralPath "$root\scripts\$scriptFile") {
                Copy-VcrFile "scripts\$scriptFile" $runtimeDir
            }
        }
        Copy-VcrFile 'packages\isolation\native\VcrAppContainerRunner.cs' $runtimeDir
        Set-Location -LiteralPath $runtimeDir
        npm.cmd ci --ignore-scripts --prefer-offline --no-audit --no-fund
        if ($LASTEXITCODE) { throw 'Snapshot dependency installation failed.' }
        Set-Location -LiteralPath $root
    }

    # Clean up legacy visual-change-review plugin files if installing to the new default amirror directory
    $legacyDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\visual-change-review'
    if (($PluginDir -ne $legacyDir) -and (Test-Path -LiteralPath $legacyDir)) {
        Get-ChildItem -LiteralPath $legacyDir -Force -ErrorAction SilentlyContinue | ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
        }
        Remove-Item -LiteralPath $legacyDir -Recurse -Force -ErrorAction SilentlyContinue
        Write-Output "Cleaned up legacy plugin folder: $legacyDir"
    }

    $runtimeSlash = $runtimeDir -replace '\\', '/'
    $nodeSlash = $node -replace '\\', '/'

    New-Item -ItemType Directory -Force -Path "$PluginDir\assets" | Out-Null
    New-Item -ItemType Directory -Force -Path "$PluginDir\skills\amirror" | Out-Null

    $pluginManifest = [ordered]@{
        name             = 'amirror'
        displayName      = 'AMirror'
        version          = '0.6.0'
        description      = 'Live split-screen full-stack sandbox, visual and code diff review, closed-loop UI verification, PR evidence cards, and 1-click Undo.'
        author           = [ordered]@{
            name = 'AMirror'
            url  = 'https://github.com/soliluqoy/amirror'
        }
        homepage         = 'https://github.com/soliluqoy/amirror'
        repository       = 'https://github.com/soliluqoy/amirror'
        logo             = 'assets/logo.svg'
        suggestedPrompts = @(
            'Open AMirror for this project and watch live changes',
            'Launch the AMirror live split workbench for my local dev server',
            'Run AMirror UI verification across desktop and mobile'
        )
    }
    Write-VcrJson "$PluginDir\plugin.json" $pluginManifest

    $mcpConfig = [ordered]@{
        mcpServers = [ordered]@{
            amirror = [ordered]@{
                command = $nodeSlash
                args    = @("$runtimeSlash/packages/mcp-adapter/dist/server.js")
                env     = [ordered]@{
                    VCR_PROVIDER = $Provider
                    VCR_HOST     = 'antigravity'
                }
            }
        }
    }
    Write-VcrJson "$PluginDir\mcp_config.json" $mcpConfig

    $hookBase = "`"$nodeSlash`" `"$runtimeSlash/packages/mcp-adapter/dist/hook-cli.js`" --host antigravity"
    $hooksConfig = [ordered]@{
        amirror = [ordered]@{
            SessionStart = @(
                [ordered]@{ type = 'command'; command = "$hookBase SessionStart"; timeout = 5 }
            )
            PreToolUse   = @(
                [ordered]@{
                    matcher = 'edit_file|write_file|run_command|replace_file_content|multi_replace_file_content|write_to_file|notebook_edit'
                    hooks   = @(
                        [ordered]@{ type = 'command'; command = "$hookBase PreToolUse"; timeout = 5 }
                    )
                }
            )
            PostToolUse  = @(
                [ordered]@{
                    matcher = 'edit_file|write_file|run_command|replace_file_content|multi_replace_file_content|write_to_file|notebook_edit'
                    hooks   = @(
                        [ordered]@{ type = 'command'; command = "$hookBase PostToolUse"; timeout = 5 }
                    )
                }
            )
            Stop         = @(
                [ordered]@{ type = 'command'; command = "$hookBase Stop"; timeout = 5 }
            )
        }
    }
    if (-not $NoHooks) {
        Write-VcrJson "$PluginDir\hooks.json" $hooksConfig
    } elseif (Test-Path -LiteralPath "$PluginDir\hooks.json") {
        Remove-Item -LiteralPath "$PluginDir\hooks.json" -Force
    }

    $logoSvg = @'
<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" fill="none">
  <rect x="14" y="14" width="100" height="100" rx="22" fill="#12171D" stroke="#6CE8CE" stroke-width="5.5"/>
  <path d="M64 20V108" stroke="#6CE8CE" stroke-width="4.5" stroke-dasharray="6 5" stroke-linecap="round"/>
  <path d="M31 92L54 36H58V92H49V76H37.5L31 92ZM41 67H49V48L41 67Z" fill="#9EB0BF"/>
  <path d="M97 92L74 36H70V92H79V76H90.5L97 92ZM87 67H79V48L87 67Z" fill="#6CE8CE"/>
</svg>
'@
    Write-Utf8NoBom "$PluginDir\assets\logo.svg" $logoSvg

    Copy-Item -LiteralPath "$root\plugin\skills\amirror\SKILL.md" -Destination "$PluginDir\skills\amirror\SKILL.md" -Force

    $readme = @"
# AMirror (Antigravity Plugin)

Native Antigravity integration for **AMirror** (``$runtimeDir``):

- **Side pane & sidebar MCP App (``AMirror``)**: live before/after visual & code diff review, 1-click Undo/Redo, click-to-target chat attachment, and project switching.
- **Full-Window Live Split Workbench (``vcr_open_live_viewer``)**: zero-touch loopback proxy with WebSocket HMR, exact React/Vue/Svelte component source mapping, original site untouched on the left, and universal full-stack shadow preview (Vite, Next.js, Cloudflare Workers, Node, Static) with API/error inspector on the right.
- **Closed-Loop UI Verification (``vcr_verify_ui``)**: automated responsive audit for console errors, failed network requests, horizontal overflow, broken media, and baseline layout shifts.
- **Visual PR Evidence Card (``vcr_export_pr_card``)**: exports a self-contained interactive Before/After HTML slider and GitHub PR Markdown summary.
- **Lifecycle Hooks**: automatically captures visual and source snapshots when watched workspaces are edited (omit with ``-NoHooks`` for public-directory packaging).
"@
    Write-Utf8NoBom "$PluginDir\README.md" $readme

    # Restart any running AMirror background daemon so the next MCP call spawns the newly built version
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'packages[\\/]service[\\/]dist[\\/]cli\.js' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

    Write-Output "Installed AMirror plugin for Antigravity at $PluginDir (runtime: $runtimeDir, provider: $Provider)"
} finally {
    Pop-Location
}

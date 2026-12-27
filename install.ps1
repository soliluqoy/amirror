# AMirror one-line installer for Antigravity (Windows PowerShell)
# Usage:
#   irm https://raw.githubusercontent.com/soliluqoy/amirror/main/install.ps1 | iex
# Optional environment overrides:
#   $env:AMIRROR_REPO = 'soliluqoy/amirror'
#   $env:AMIRROR_VERSION = 'latest'   # or a tag like 'v0.6.0' or 'main'
#   $env:AMIRROR_PLUGIN_DIR = "$env:USERPROFILE\.gemini\config\plugins\amirror"
#   $env:AMIRROR_NO_HOOKS = '1'
#   $env:AMIRROR_SKIP_BROWSER = '1'

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$Repo = if ($env:AMIRROR_REPO) { $env:AMIRROR_REPO } else { 'soliluqoy/amirror' }
$Version = if ($env:AMIRROR_VERSION) { $env:AMIRROR_VERSION } else { 'latest' }
$PluginDir = if ($env:AMIRROR_PLUGIN_DIR) { $env:AMIRROR_PLUGIN_DIR } else { Join-Path $env:USERPROFILE '.gemini\config\plugins\amirror' }
$NoHooks = $env:AMIRROR_NO_HOOKS -eq '1'
$SkipBrowser = $env:AMIRROR_SKIP_BROWSER -eq '1'

Write-Host "==> Installing AMirror for Antigravity..." -ForegroundColor Cyan

# 1. Verify Node.js 24+ and npm
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "Node.js 24+ is required. Install it from https://nodejs.org and re-run this installer."
}
$nodeMajor = [int](& $nodeCmd.Source -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 24) {
    throw "Node.js 24+ is required (found v$(& $nodeCmd.Source -v)). Upgrade from https://nodejs.org and re-run."
}
$npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npmCmd) {
    throw "npm is required alongside Node.js."
}

$tmpDir = Join-Path ([IO.Path]::GetTempPath()) ("amirror-install-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

function Stop-AmirrorDaemon {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'packages[\\/]service[\\/]dist[\\/]cli\.js' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

try {
    $stageDir = Join-Path $tmpDir 'bundle'
    $usedRelease = $false

    # 2. Try fast-path prebuilt GitHub Release zip first (unless AMIRROR_VERSION=main)
    if ($Version -ne 'main') {
        $releaseUrl = if ($Version -eq 'latest') {
            "https://github.com/$Repo/releases/latest/download/amirror-antigravity.zip"
        } else {
            "https://github.com/$Repo/releases/download/$Version/amirror-antigravity.zip"
        }
        $zipFile = Join-Path $tmpDir 'amirror-antigravity.zip'
        try {
            Write-Host "    Downloading prebuilt bundle from $releaseUrl ..."
            Invoke-WebRequest -Uri $releaseUrl -OutFile $zipFile -UseBasicParsing
            New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
            Expand-Archive -LiteralPath $zipFile -DestinationPath $stageDir -Force
            if (Test-Path -LiteralPath (Join-Path $stageDir 'plugin.json')) {
                $usedRelease = $true
            }
        } catch {
            Write-Host "    Prebuilt release zip not found ($($_.Exception.Message)); falling back to building from GitHub source..." -ForegroundColor Yellow
        }
    }

    # 3. Fallback: download GitHub source archive, build, and pack
    if (-not $usedRelease) {
        $branch = if ($Version -eq 'latest') { 'main' } else { $Version }
        $srcZip = Join-Path $tmpDir 'source.zip'
        $srcUrl = "https://github.com/$Repo/archive/refs/heads/$branch.zip"
        Write-Host "    Downloading source archive from $srcUrl ..."
        Invoke-WebRequest -Uri $srcUrl -OutFile $srcZip -UseBasicParsing
        $srcExtract = Join-Path $tmpDir 'src'
        Expand-Archive -LiteralPath $srcZip -DestinationPath $srcExtract -Force
        $repoDir = (Get-ChildItem -Directory -LiteralPath $srcExtract | Select-Object -First 1).FullName
        if (-not $repoDir) { throw "Failed to extract repository source archive." }

        Push-Location $repoDir
        try {
            Write-Host "    Installing build dependencies and compiling AMirror..."
            & $npmCmd.Source ci --ignore-scripts --no-audit --no-fund
            if ($LASTEXITCODE) { throw "npm ci failed." }
            & $npmCmd.Source run build
            if ($LASTEXITCODE) { throw "npm run build failed." }
            $packArgs = @('scripts/pack-antigravity.mjs', '--out', $stageDir)
            if ($NoHooks) { $packArgs += '--no-hooks' }
            & $nodeCmd.Source @packArgs
            if ($LASTEXITCODE) { throw "pack-antigravity.mjs failed." }
        } finally {
            Pop-Location
        }
    }

    if ($NoHooks -and (Test-Path -LiteralPath (Join-Path $stageDir 'hooks.json'))) {
        Remove-Item -LiteralPath (Join-Path $stageDir 'hooks.json') -Force
    }

    # 4. Stop any running AMirror daemon and replace plugin directory atomically
    Stop-AmirrorDaemon

    # Clean up legacy visual-change-review folder if present
    $legacyDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\visual-change-review'
    if (($PluginDir -ne $legacyDir) -and (Test-Path -LiteralPath $legacyDir)) {
        Remove-Item -LiteralPath $legacyDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    if (Test-Path -LiteralPath $PluginDir) {
        Remove-Item -LiteralPath $PluginDir -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $PluginDir) | Out-Null
    Copy-Item -LiteralPath $stageDir -Destination $PluginDir -Recurse -Force

    # 5. Install production runtime dependencies inside $PluginDir\runtime
    $runtimeDir = Join-Path $PluginDir 'runtime'
    Push-Location $runtimeDir
    try {
        Write-Host "    Installing runtime dependencies..."
        & $npmCmd.Source ci --omit=dev --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE) { throw "Runtime dependency installation failed." }

        if (-not $SkipBrowser) {
            Write-Host "    Ensuring Playwright Chromium browser is installed..."
            & $nodeCmd.Source (Join-Path $runtimeDir 'node_modules\playwright\cli.js') install chromium
            if ($LASTEXITCODE) {
                Write-Warning "Playwright Chromium install exited with code $LASTEXITCODE. You can run 'npx playwright install chromium' later."
            }
        }
    } finally {
        Pop-Location
    }

    Write-Host ""
    Write-Host "AMirror installed for Antigravity at: $PluginDir" -ForegroundColor Green
    Write-Host "Restart Antigravity (or refresh Plugins) if AMirror does not appear immediately." -ForegroundColor DarkGray
} finally {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}

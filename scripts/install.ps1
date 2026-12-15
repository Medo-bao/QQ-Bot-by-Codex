param([string]$CodexCommand)
$ErrorActionPreference = 'Stop'
$pluginRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Push-Location -LiteralPath $pluginRoot
try {
    # Avoid routing the build through cmd.exe. A long Windows PATH can break both npm.cmd and Volta's node shim.
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $volta = Join-Path (Split-Path -Parent $node) 'volta.exe'
    if (Test-Path -LiteralPath $volta -PathType Leaf) {
        $node = & $volta which node
        if ($LASTEXITCODE -ne 0 -or !$node -or !(Test-Path -LiteralPath $node -PathType Leaf)) { throw 'Cannot locate the active Volta Node.js runtime' }
    }
    if (!$CodexCommand) {
        $nativeCodex = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        $CodexCommand = if ($nativeCodex) { $nativeCodex.Source } else { 'codex.cmd' }
    }
    & $node node_modules/typescript/bin/tsc --noEmit
    if ($LASTEXITCODE -ne 0) { throw 'Type check failed' }
    & $node scripts/build.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
    & $node scripts/package-plugin.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Packaging failed' }
    & $CodexCommand plugin marketplace add $pluginRoot
    if ($LASTEXITCODE -ne 0) { throw 'Marketplace registration failed' }
    & $CodexCommand plugin add codex-qqbot@qqbot-local
    if ($LASTEXITCODE -ne 0) { throw 'Plugin installation failed' }
    & $CodexCommand plugin list
} finally { Pop-Location }

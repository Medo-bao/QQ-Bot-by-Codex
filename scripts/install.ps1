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
        if ($env:CODEX_APP_RUNTIME_CLI_PATH -and (Test-Path -LiteralPath $env:CODEX_APP_RUNTIME_CLI_PATH -PathType Leaf)) {
            $CodexCommand = $env:CODEX_APP_RUNTIME_CLI_PATH
        } else {
            $nativeCodex = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            $CodexCommand = if ($nativeCodex) { $nativeCodex.Source } else { 'codex.cmd' }
        }
    }
    & $node -e "const [major,minor]=process.versions.node.split('.').map(Number);if(major<22||(major===22&&minor<13))process.exit(1)"
    if ($LASTEXITCODE -ne 0) { throw 'Node.js 22.13.0 or newer is required' }
    if (Test-Path -LiteralPath 'scripts/build.mjs' -PathType Leaf) {
        & $node node_modules/typescript/bin/tsc --noEmit
        if ($LASTEXITCODE -ne 0) { throw 'Type check failed' }
        & $node scripts/build.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
        & $node scripts/package-plugin.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Packaging failed' }
    }
    $package = Join-Path $pluginRoot 'release\codex-qqbot'
    foreach ($required in @('.codex-plugin\plugin.json', '.mcp.json', 'dist\cli.js', 'dist\settings.html')) {
        if (!(Test-Path -LiteralPath (Join-Path $package $required) -PathType Leaf)) { throw "Incomplete QQ Bot package: $required" }
    }
    # Pin Node in the installed copy while keeping the marketplace portable.
    $manifest = Join-Path $package '.mcp.json'
    $original = [IO.File]::ReadAllBytes($manifest)
    $local = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    $local.mcpServers.qqbot.command = $node
    try {
        [IO.File]::WriteAllText($manifest, ($local | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new($false))
        & $CodexCommand plugin marketplace add $pluginRoot
        if ($LASTEXITCODE -ne 0) { throw 'Marketplace registration failed' }
        & $CodexCommand plugin add codex-qqbot@qqbot-local
        if ($LASTEXITCODE -ne 0) { throw 'Plugin installation failed' }
    } finally { [IO.File]::WriteAllBytes($manifest, $original) }
    & $CodexCommand plugin list
} finally { Pop-Location }

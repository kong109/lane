param(
    [string]$Version,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
$nodeSupported = $false
if ($node) {
    try {
        & $node.Source -e "var v = process.versions.node.split('.'); process.exit(v[0] > 20 || (+v[0] === 20 && v[1] >= 3) ? 0 : 1)" 2>$null
        $nodeSupported = $LASTEXITCODE -eq 0
    } catch {}
}
if (-not $nodeSupported) {
    [Console]::Error.WriteLine('lane: Node.js 20.3.0 or later is required on PATH')
    exit 1
}

$scratch = $null
try {
    $archive = $env:LANE_INSTALL_ARCHIVE
    if (-not $Version -and -not $archive) {
        try {
            $release = Invoke-RestMethod -UseBasicParsing -Uri 'https://api.github.com/repos/kong109/lane/releases/latest'
        } catch {
            throw 'could not find the latest GitHub release'
        }
        $Version = $release.tag_name
        if (-not $Version) { throw 'the latest GitHub release has no tag' }
    }
    if ($Version -and $Version -cnotmatch '\Av[0-9]+\.[0-9]+\.[0-9]+\z') {
        throw 'expected a release tag such as v0.1.0'
    }

    $scratch = Join-Path ([IO.Path]::GetTempPath()) ('lane-install-' + [Guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($scratch)
    if (-not $archive) {
        $archive = Join-Path $scratch 'release.zip'
        try {
            Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/kong109/lane/archive/refs/tags/$Version.zip" -OutFile $archive
        } catch {
            throw "could not download lane $Version from GitHub"
        }
    }

    $sourceDir = Join-Path $scratch 'source'
    try {
        Expand-Archive -LiteralPath $archive -DestinationPath $sourceDir
    } catch {
        throw 'could not unpack the lane source archive'
    }
    $roots = @(Get-ChildItem -LiteralPath $sourceDir -Directory)
    if ($roots.Count -ne 1) { throw 'invalid lane source archive' }
    $source = $roots[0].FullName
    $installer = Join-Path $source 'scripts/install-release.mjs'
    if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw 'invalid lane source archive' }

    $installArgs = @($source)
    if ($Version) { $installArgs += $Version }
    if ($Force) { $installArgs += '--force' }
    & $node.Source $installer @installArgs
    exit $LASTEXITCODE
} catch {
    [Console]::Error.WriteLine("lane: $($_.Exception.Message)")
    exit 1
} finally {
    if ($scratch -and (Test-Path -LiteralPath $scratch)) {
        Remove-Item -LiteralPath $scratch -Recurse -Force
    }
}

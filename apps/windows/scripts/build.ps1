# Builds the app with .NET in it, so that it runs on a PC without. Windows only.
# Usage: scripts\build.ps1 [Debug|Release] [-Version 0.1.1] [-SkipTests]
# Writes build\publish\<configuration>\somora, the folder the app runs from, and packs it as
# build\dist\somora-windows-<version>.zip, the file to hand out (a debug build
# as ...-debug.zip).
# -Version is for trying an update; else it is the one in Somora.App.csproj.
# Signed when signing.ps1 finds a certificate.
param(
    [ValidateSet('Debug', 'Release')] [string] $Configuration = 'Debug',
    [string] $Version = '',
    [switch] $SkipTests
)
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
. (Join-Path $PSScriptRoot 'common.ps1')

$more = @()
if ($Version) { $more += "-p:Version=$Version" }
Invoke-Tool dotnet restore
Invoke-Tool dotnet build --no-restore -c $Configuration @more
if (-not $SkipTests) { Invoke-Tool dotnet test --no-build -c $Configuration }

$out = Join-Path (Get-Location) "build\publish\$Configuration\somora"
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
# Two programs, one folder: they share .NET. Each is told that it brings .NET along.
$publish = @('-c', $Configuration, '-r', 'win-x64', '-p:SelfContained=true', '-o', $out) + $more
Invoke-Tool dotnet publish src\Somora.Terminal\Somora.Terminal.csproj @publish
Invoke-Tool dotnet publish src\Somora.App\Somora.App.csproj @publish

# Without one of these the app starts not at all, or lacks something nobody sees at once.
$needed = 'Somora.exe', 'Somora.dll', 'Somora.pri', 'Somora.runtimeconfig.json', 'somora-terminal.exe', 'somora-terminal.dll',
    'somora-terminal.runtimeconfig.json', 'NetSparkle.dll', 'coreclr.dll', 'Microsoft.ui.xaml.dll', 'WebView2Loader.dll', 'rg.exe',
    'ripgrep-LICENSE', 'NetSparkle-LICENSE', 'cua-driver.exe', 'cua-LICENSE', 'cua-THIRD_PARTY_NOTICES.md', 'Assets\somora.ico', 'Assets\somora.png',
    'Assets\tray-online.ico', 'Assets\tray-screen.ico'
$missing = @($needed | Where-Object { -not (Test-Path (Join-Path $out $_)) })
if ($missing) { throw "missing in the build: $($missing -join ', ')" }

$ours = @('Somora.exe', 'Somora.dll', 'Somora.Core.dll', 'somora-terminal.exe', 'somora-terminal.dll', 'NetSparkle.dll', 'rg.exe', 'cua-driver.exe' | ForEach-Object { Join-Path $out $_ })
& (Join-Path $PSScriptRoot 'signing.ps1') @ours

# What belongs to this version: an update takes away what the next one no longer has.
$list = Join-Path $out 'files.txt'
$files = @(Get-ChildItem $out -Recurse -File | ForEach-Object { $_.FullName.Substring($out.Length + 1) }) + 'files.txt'
[IO.File]::WriteAllLines($list, [string[]] $files)

$dist = Join-Path (Get-Location) 'build\dist'
New-Item $dist -ItemType Directory -Force | Out-Null
$built = Get-AppVersion (Join-Path $out 'Somora.dll')
$suffix = if ($Configuration -eq 'Debug') { '-debug' } else { '' }
$zip = Join-Path $dist "somora-windows-$built$suffix.zip"
Compress-Folder $out $zip
Write-Output "built: $zip"

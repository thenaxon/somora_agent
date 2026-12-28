# Puts a build into the update feed.
# Usage: scripts\appcast.ps1 <zip> <download-url> [feed]   (feed: appcast.xml)
# The newest version comes first; the ten newest stay. For a test the address may be the
# name of a file beside the feed.
#
# Signed when SOMORA_UPDATE_KEY names a folder with NetSparkle_Ed25519.priv and .pub: each
# file in the feed, and the feed as a whole in <feed>.signature, which has to be served beside
# it. Change a signed feed only through this script. To make the keys, once, outside of the
# repository:
#   $env:SOMORA_UPDATE_KEY = 'C:\keys'; scripts\appcast.ps1 -NewKey
# and put the public one into Somora.App.csproj (UpdatePublicKey). From then on the app
# takes nothing that is not signed with it.
param([string] $Zip, [string] $Url, [string] $Feed = '', [switch] $NewKey)
$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '..'
. (Join-Path $PSScriptRoot 'common.ps1')
Add-Type -AssemblyName System.IO.Compression.FileSystem

# NetSparkle's own tool: neither PowerShell nor .NET signs with Ed25519.
function Get-Signer {
    $version = '2.9.0'
    $folder = Join-Path $root "Tools/netsparkle-$version"
    $tool = @(Get-ChildItem $folder -Filter 'netsparkle-generate-appcast*' -File -ErrorAction SilentlyContinue)[0]
    if (-not $tool) {
        Invoke-Tool dotnet tool install NetSparkleUpdater.Tools.AppCastGenerator --version $version --tool-path $folder | Out-Host
        $tool = @(Get-ChildItem $folder -Filter 'netsparkle-generate-appcast*' -File)[0]
    }
    return $tool.FullName
}

function Get-Signature([string] $file) {
    $said = (Invoke-Tool (Get-Signer) --generate-signature $file --key-path $env:SOMORA_UPDATE_KEY) -join "`n"
    if ($said -notmatch 'Signature:\s*([A-Za-z0-9+/]{86}==)') { throw "no signature of ${file}: $said" }
    return $Matches[1]
}

if ($NewKey) {
    if (-not $env:SOMORA_UPDATE_KEY) { throw 'SOMORA_UPDATE_KEY has to name the folder for the keys' }
    if (Test-Path (Join-Path $env:SOMORA_UPDATE_KEY 'NetSparkle_Ed25519.priv')) { throw "there is a key already in $env:SOMORA_UPDATE_KEY" }
    New-Item $env:SOMORA_UPDATE_KEY -ItemType Directory -Force | Out-Null
    Invoke-Tool (Get-Signer) --generate-keys --key-path $env:SOMORA_UPDATE_KEY | Out-Host
    Write-Output "public key: $((Get-Content (Join-Path $env:SOMORA_UPDATE_KEY 'NetSparkle_Ed25519.pub') -Raw).Trim())"
    return
}
if (-not $Zip -or -not $Url) { throw 'usage: scripts\appcast.ps1 <zip> <download-url> [feed]' }
$Zip = (Resolve-Path $Zip).ProviderPath
$Feed = if ($Feed) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Feed) } else { Join-Path (Resolve-Path $root).ProviderPath 'appcast.xml' }
$isSigned = [bool] $env:SOMORA_UPDATE_KEY

# The version, from the build itself.
$work = Join-Path ([IO.Path]::GetTempPath()) "somora-appcast-$([Guid]::NewGuid().ToString('N'))"
New-Item $work -ItemType Directory | Out-Null
try {
    $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
    try {
        $entry = $archive.GetEntry('somora/Somora.dll')
        if (-not $entry -or -not $archive.GetEntry('somora/Somora.exe') -or -not $archive.GetEntry('somora/somora-terminal.exe')) { throw "not a build of scripts\build.ps1: $Zip" }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $work 'Somora.dll'))
    }
    finally { $archive.Dispose() }
    $version = Get-AppVersion (Join-Path $work 'Somora.dll')
}
finally { Remove-Item $work -Recurse -Force }
if ((Get-Content (Join-Path $root 'src/Somora.App/Somora.App.csproj') -Raw) -notmatch '<TargetPlatformMinVersion>([\d.]+)<') { throw 'no TargetPlatformMinVersion in Somora.App.csproj' }
$minimum = $Matches[1]

$signature = ''
if ($isSigned) { $signature = "sparkle:edSignature=`"$(Get-Signature $Zip)`" " }
$date = [DateTime]::UtcNow.ToString('ddd, dd MMM yyyy HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
$item = @"
    <item>
      <title>somora $version</title>
      <pubDate>$date +0000</pubDate>
      <sparkle:version>$version</sparkle:version>
      <sparkle:shortVersionString>$version</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>$minimum</sparkle:minimumSystemVersion>
      <enclosure url="$([Security.SecurityElement]::Escape($Url))" $($signature)length="$((Get-Item $Zip).Length)" type="application/octet-stream"/>
    </item>
"@
# The items there were, without this version.
$items = @($item)
if (Test-Path $Feed) {
    $items += @([regex]::Matches([IO.File]::ReadAllText($Feed), '(?s)    <item>.*?</item>') | ForEach-Object Value |
        Where-Object { -not $_.Contains("<sparkle:version>$version</sparkle:version>") })
}
$text = @"
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>somora for Windows</title>
$(($items | Select-Object -First 10) -join "`n")
  </channel>
</rss>

"@
# Without a mark at its start: the signature would not count it, and be wrong.
[IO.File]::WriteAllText($Feed, $text.Replace("`r`n", "`n"), (New-Object Text.UTF8Encoding $false))
if ($isSigned) { [IO.File]::WriteAllText("$Feed.signature", (Get-Signature $Feed)) }
else {
    if (Test-Path "$Feed.signature") { Remove-Item "$Feed.signature" }
    Write-Output 'not signed: SOMORA_UPDATE_KEY is not set'
}
Write-Output "${Feed}: somora $version -> $Url"

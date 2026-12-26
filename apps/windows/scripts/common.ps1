# What the scripts share. Works in Windows PowerShell 5.1, which every Windows has.
# Plain ASCII in all of them: 5.1 reads files without a mark in the PC's old code page.

# Runs a program and stops when it fails, which PowerShell does not do by itself.
function Invoke-Tool {
    $program = $args[0]
    # Stays a list with one in it: a lone text would be handed over letter by letter.
    $arguments = @($args | Select-Object -Skip 1)
    & $program @arguments
    if ($LASTEXITCODE -ne 0) { throw "$program $($arguments -join ' ') ended with code $LASTEXITCODE" }
}

# The version of a build, from its Somora.dll.
function Get-AppVersion([string] $file) {
    $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($file).ProductVersion
    if (-not $version) { throw "no version in $file" }
    return $version.Split('+')[0]
}

# With the folder itself in it, as the Mac's zip holds somora.app. Entry
# names use /: the zip format wants it, and CreateFromDirectory on
# PowerShell 5.1 would write \, which appcast.ps1 and other unpackers
# do not understand.
function Compress-Folder([string] $folder, [string] $zip) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Add-Type -AssemblyName System.IO.Compression # ZipArchiveMode, on 5.1
    if (Test-Path $zip) { Remove-Item $zip }
    $root = (Get-Item $folder)
    $archive = [IO.Compression.ZipFile]::Open($zip, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in Get-ChildItem $folder -Recurse -File) {
            $name = $root.Name + '/' + $file.FullName.Substring($root.FullName.Length + 1).Replace('\', '/')
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $file.FullName, $name, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    } finally { $archive.Dispose() }
}

# A fixed version, checked against its checksum.
function Get-Checked([string] $url, [string] $sha256, [string] $file) {
    $ProgressPreference = 'SilentlyContinue' # Else 5.1 takes minutes.
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest $url -OutFile $file -UseBasicParsing
    $found = (Get-FileHash $file -Algorithm SHA256).Hash
    if ($found -ne $sha256) {
        Remove-Item $file
        throw "wrong checksum of ${url}: $found"
    }
}

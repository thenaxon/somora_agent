# Signs files when there is a certificate; without one it says so and does nothing.
# Usage: scripts\signing.ps1 <file>...   (build.ps1 and installer.ps1 call it)
#
# There is none yet. What one would add:
# - Windows shows who made the app ("Verified publisher") in place of "Unknown publisher".
# - SmartScreen stops warning about the downloaded zip and installer. Not at once: a
#   normal (OV) certificate has to earn its reputation with downloads.
# - Smart App Control and rules in companies let the app start at all.
# - Virus scanners are less suspicious of a new file.
# It does nothing for updates: those have a key of their own (appcast.ps1), as on a Mac
# Sparkle's key is not the Developer ID.
#
# Where the certificate comes from, one of:
#   SOMORA_SIGN_THUMBPRINT   its thumbprint in this person's certificate store, where tokens
#                            and smart cards show theirs too
#   SOMORA_SIGN_ARGUMENTS    signtool's own arguments that name it, for a service such as
#                            Azure: /dlib "C:\...\Azure.CodeSigning.Dlib.dll" /dmdf "C:\...\account.json"
# And if wanted:
#   SOMORA_SIGN_TIMESTAMP    the timestamp server (else DigiCert's). With a timestamp a
#                            signature stays good after the certificate has run out.
#   SIGNTOOL                 signtool.exe, else the one the build got from NuGet
param([Parameter(ValueFromRemainingArguments)] [string[]] $Files)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

if (-not $env:SOMORA_SIGN_THUMBPRINT -and -not $env:SOMORA_SIGN_ARGUMENTS) {
    Write-Output 'not signed: no certificate (see scripts\signing.ps1)'
    return
}
$tool = $env:SIGNTOOL
if (-not $tool) {
    $packages = if ($env:NUGET_PACKAGES) { $env:NUGET_PACKAGES } else { Join-Path $env:USERPROFILE '.nuget\packages' }
    $tool = Get-ChildItem (Join-Path $packages 'microsoft.windows.sdk.buildtools\*\bin\*\x64\signtool.exe') -ErrorAction SilentlyContinue |
        Sort-Object FullName | Select-Object -Last 1 -ExpandProperty FullName
    if (-not $tool) { throw 'no signtool.exe: run scripts\build.ps1 first, or set SIGNTOOL' }
}
$timestamp = if ($env:SOMORA_SIGN_TIMESTAMP) { $env:SOMORA_SIGN_TIMESTAMP } else { 'http://timestamp.digicert.com' }
$arguments = "sign /fd SHA256 /td SHA256 /tr $timestamp "
$arguments += if ($env:SOMORA_SIGN_THUMBPRINT) { "/sha1 $env:SOMORA_SIGN_THUMBPRINT" } else { $env:SOMORA_SIGN_ARGUMENTS }
foreach ($file in $Files) { $arguments += " `"$file`"" }
# One text, not a list: the arguments of a service come with quotes of their own.
$process = Start-Process $tool $arguments -NoNewWindow -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "signtool ended with code $($process.ExitCode)" }

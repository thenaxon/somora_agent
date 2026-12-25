# Makes the installer out of what scripts\build.ps1 Release has built. Windows only.
# Usage: scripts\build.ps1 Release; scripts\installer.ps1
# Writes build\dist\somora-windows-setup-<version>.exe.
# The first time it gets Inno Setup, one version, checked, into Tools\. Not in the repository.
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
. (Join-Path $PSScriptRoot 'common.ps1')

$app = Join-Path (Get-Location) 'build\publish\Release\somora'
if (-not (Test-Path (Join-Path $app 'files.txt'))) { throw 'nothing to pack: run scripts\build.ps1 Release first' }
$version = Get-AppVersion (Join-Path $app 'Somora.dll')

$inno = '6.7.4'
$sum = 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c'
$tools = Join-Path (Get-Location) 'Tools'
$compiler = Join-Path $tools "innosetup-$inno\ISCC.exe"
if (-not (Test-Path $compiler)) {
    New-Item $tools -ItemType Directory -Force | Out-Null
    $setup = Join-Path $tools "innosetup-$inno.exe"
    Get-Checked "https://github.com/jrsoftware/issrc/releases/download/is-$($inno.Replace('.', '_'))/innosetup-$inno.exe" $sum $setup
    # Portable: no entry among the installed apps and nothing in the registry.
    $process = Start-Process $setup "/PORTABLE=1 /CURRENTUSER /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$tools\innosetup-$inno`"" -Wait -PassThru
    Remove-Item $setup
    if ($process.ExitCode -ne 0 -or -not (Test-Path $compiler)) { throw "Inno Setup was not unpacked (code $($process.ExitCode))" }
}

$arguments = @('/Qp', "/DAppVersion=$version", "/DSource=$app", "/DOutput=$(Join-Path (Get-Location) 'build\dist')")
if ($env:SOMORA_SIGN_THUMBPRINT -or $env:SOMORA_SIGN_ARGUMENTS) {
    # Inno Setup calls it for the installer and the uninstaller inside; $q is a quote and $f the file.
    $arguments += '/DSigned', ('/Ssomora=powershell.exe -NoProfile -ExecutionPolicy Bypass -File $q' + (Join-Path $PSScriptRoot 'signing.ps1') + '$q $f')
}
Invoke-Tool $compiler @arguments (Join-Path $PSScriptRoot 'installer.iss')
Write-Output "built: build\dist\somora-windows-setup-$version.exe"

# Install somora on this PC: the server in a WSL distribution of its own, "somora".
# Started by the app in a window of its own, because the setup assistant asks
# questions. Safe to run again: what is in place is kept.
#
# The distribution is the app's: a user without a password and without sudo
# (the system part is done here, as root), no Windows programs and no Windows
# drives inside (agents reach this PC only through the app and its levels),
# systemd for the service. A task at sign-in keeps WSL running.
param([string]$InstallerArguments = '')

# Not Stop: Windows PowerShell 5.1 turns what a native program writes to stderr into an error
# that ends the script under Stop, and wsl.exe without WSL does just that (its window closed
# empty on a PC without WSL). Cmdlets that must stop say so; anything else unforeseen is shown.
$ErrorActionPreference = 'Continue'
$env:WSL_UTF8 = '1'
$OutputEncoding = New-Object System.Text.UTF8Encoding $false
$distribution = 'somora'
$base = 'Ubuntu-24.04'
$task = 'somora WSL (app)'
# Marks the distribution as the app's: one of the same name made by hand is left alone.
$mark = '/etc/somora-app'
$port = 18737

function Say([string]$text) { Write-Host ''; Write-Host $text -ForegroundColor Cyan }
function Fail([string]$text) {
    Write-Host ''
    Write-Host $text -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}
# A script for bash, through stdin: no quoting through wsl.exe, no carriage returns.
# PowerShell ends what it pipes with CR LF; the exit before it keeps bash from that line.
trap { Fail "Something went wrong: $($_.Exception.Message)" }
function AsRoot([string]$script) {
    (($script -replace "`r", '') + "`nexit `$?`n") | & wsl.exe -d $distribution -u root -- bash -s
    if ($LASTEXITCODE -ne 0) { Fail "The step in WSL failed (exit $LASTEXITCODE)." }
}
# Without WSL, Windows 11's wsl.exe installs it by itself when it has a console to show that in:
# every call before WSL is there gets no input, and then only says it is missing.
function Distributions { ($null | & wsl.exe -l -q 2>$null) | ForEach-Object { $_.Trim() } | Where-Object { $_ } }

Write-Host 'Install somora on this PC' -ForegroundColor Green
Write-Host "somora runs in WSL, in a Linux of its own named '$distribution'. Windows reaches it at http://localhost:$port."

# 0. A somora already answering here (in another WSL distribution, say) holds the port:
# WSL's distributions share one network.
try {
    Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/auth/status" -TimeoutSec 3 -ErrorAction Stop | Out-Null
    $taken = $true
} catch { $taken = $null -ne $_.Exception.Response }
if ($taken -and (Distributions) -notcontains $distribution) {
    Fail "somora already runs on this PC at http://localhost:$port. Connect the app to it with the key from 'somora key' there."
}

# 1. WSL itself. Without it Windows needs administrator rights and a restart.
$null | & wsl.exe --version *> $null
if ($LASTEXITCODE -ne 0) {
    Say 'WSL is not installed yet. Windows asks for administrator rights to install it.'
    try { $install = Start-Process wsl.exe -ArgumentList '--install', '--no-distribution' -Verb RunAs -Wait -PassThru -ErrorAction Stop }
    catch { Fail 'WSL was not installed: administrator rights were refused.' }
    if ($install.ExitCode -ne 0) { Fail "WSL was not installed (exit $($install.ExitCode))." }
    Say 'WSL is installed. Restart Windows, then choose "Install somora on this PC..." in the app again.'
    Read-Host 'Press Enter to close'
    exit 2
}

# 2. The distribution, Ubuntu under the name somora.
if ((Distributions) -notcontains $distribution) {
    Say "Downloading $base for somora (about 400 MB)..."
    & wsl.exe --install -d $base --name $distribution --no-launch --web-download
    if ($LASTEXITCODE -ne 0) { Fail "WSL could not install $base. Is virtualization turned on in the PC's firmware?" }
    if ((Distributions) -notcontains $distribution) { Fail "WSL reported no distribution '$distribution' after the install." }
    & wsl.exe -d $distribution -u root --exec touch $mark
    if ($LASTEXITCODE -ne 0) { Fail "The step in WSL failed (exit $LASTEXITCODE)." }
}
& wsl.exe -d $distribution -u root --exec test -f $mark
if ($LASTEXITCODE -ne 0) { Fail "There is a WSL distribution named '$distribution' that this app did not make. It stays as it is; rename or remove it to install somora here." }

# 3. The system part, as root: the user, packages, wsl.conf, lingering.
$user = $env:USERNAME.ToLowerInvariant() -replace '[^a-z0-9_-]', ''
if ($user -notmatch '^[a-z_][a-z0-9_-]{0,31}$' -or $user -eq 'root') { $user = 'somora' }
Say "Preparing Linux (user '$user', packages)..."
$noTrack = if ($env:DO_NOT_TRACK) { 'yes' } else { '' }
AsRoot @"
set -e
export DEBIAN_FRONTEND=noninteractive
id -u $user >/dev/null 2>&1 || useradd -m -s /bin/bash $user
apt-get update -qq
apt-get install -y -qq curl ca-certificates git tmux ripgrep build-essential python3 dbus-x11 >/dev/null
if [ -n "$noTrack" ]; then
  mkdir -p /home/$user/.config/systemd/user/somora.service.d
  printf '[Service]\nEnvironment=DO_NOT_TRACK=1\n' > /home/$user/.config/systemd/user/somora.service.d/no-track.conf
  chown -R ${user}: /home/$user/.config
fi
"@
$conf = @"
[boot]
systemd=true

[automount]
enabled=false
mountFsTab=false

[interop]
enabled=false
appendWindowsPath=false

[user]
default=$user
"@
$conf = $conf -replace "`r", ''
# wsl.conf counts from the next start: only a changed one ends what runs.
$current = (& wsl.exe -d $distribution -u root --exec cat /etc/wsl.conf 2>$null) -join "`n"
if ($current.Trim() -ne $conf.Trim()) {
    AsRoot "cat > /etc/wsl.conf <<'CONF'`n$conf`nCONF"
    # The new wsl.conf (no Windows drives or programs, the user) holds only after this.
    & wsl.exe --terminate $distribution *> $null
    if ($LASTEXITCODE -ne 0) { Fail "WSL did not restart '$distribution' with its new settings (exit $LASTEXITCODE)." }
}
# systemd needs a moment after a start.
AsRoot "for i in 1 2 3 4 5 6 7 8 9 10; do loginctl enable-linger $user 2>/dev/null && exit 0; sleep 1; done; loginctl enable-linger $user"

# 4. Keep WSL running after its last window closes, from every sign-in on.
# Without it somora still runs while a WSL window is open: a warning, not the end.
Say 'Keeping somora running after this window closes...'
try {
    $arguments = "--headless wsl.exe -d $distribution --exec dbus-launch true"
    $present = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    if (-not $present -or $present.Actions[0].Arguments -ne $arguments) {
        $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arguments
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
        # Also on a laptop that is unplugged at sign-in.
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Description 'Keeps WSL running for the somora server.' -Force -ErrorAction Stop | Out-Null
    }
    Start-ScheduledTask -TaskName $task -ErrorAction Stop
} catch { Write-Host "The task '$task' could not be set up: $($_.Exception.Message). somora stops some seconds after the last WSL window closes." -ForegroundColor Yellow }

# 5. somora itself: the official installer, then the setup assistant.
Say 'Running the somora installer...'
$track = if ($noTrack) { 'DO_NOT_TRACK=1 ' } else { '' }
& wsl.exe -d $distribution --cd '~' -- bash -lc "curl -fsSL https://somora.ai/install.sh -o /tmp/somora-install.sh && ${track}SOMORA_INSTALLED_BY=windows-app bash /tmp/somora-install.sh --no-sudo $InstallerArguments"
$installed = $LASTEXITCODE -eq 0

# 6. Is it running?
$running = $false
for ($i = 0; $i -lt 20 -and -not $running; $i++) {
    try { $running = (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/auth/status" -TimeoutSec 3 -ErrorAction Stop).StatusCode -eq 200 }
    catch { Start-Sleep -Seconds 3 }
}
if ($running) {
    Say 'somora runs. The app connects by itself; this window can close.'
} elseif ($installed) {
    Say "somora is installed but not running yet. Run 'wsl -d $distribution' and then 'somora setup' to finish."
} else {
    Fail "The installer stopped. Choose 'Install somora on this PC...' again to retry; what is done is kept."
}
Read-Host 'Press Enter to close'

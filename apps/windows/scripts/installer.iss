; The installer: for one person, without an administrator. scripts\installer.ps1 calls
; Inno Setup with AppVersion, Source and Output.

[Setup]
; The app knows this number too (Installed.cs). It must never change.
AppId={{7E0B6B0C-5A0D-4C57-9C39-6D2B3B1F5C11}
AppName=somora
AppVersion={#AppVersion}
AppVerName=somora {#AppVersion}
AppPublisher=somora
AppPublisherURL=https://somora.ai
VersionInfoVersion={#AppVersion}
PrivilegesRequired=lowest
; Always the same place: uninstalling removes the whole folder.
DefaultDirName={localappdata}\Programs\somora
DisableDirPage=yes
DisableProgramGroupPage=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19041
; Made by the app as long as it runs (Program.cs).
AppMutex=ai.somora.windows
; Open terminals and background commands of agents: asks before it ends them.
CloseApplications=yes
RestartApplications=no
SetupIconFile=..\src\Somora.App\Assets\somora.ico
UninstallDisplayIcon={app}\Somora.exe
UninstallDisplayName=somora
WizardStyle=modern
Compression=lzma2
SolidCompression=yes
OutputDir={#Output}
OutputBaseFilename=somora-windows-setup-{#AppVersion}
#ifdef Signed
SignTool=somora
#endif

[Tasks]
; Later it is changed in the tray's menu, so an update does not ask again.
Name: autostart; Description: "Open at Login"; Flags: unchecked; Check: IsFirst

[Files]
Source: "{#Source}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\somora"; Filename: "{app}\Somora.exe"

[Registry]
; The same as OpenAtLogin.cs makes. The app takes it back when it is uninstalled (--remove).
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "somora"; ValueData: """{app}\Somora.exe"""; Tasks: autostart
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"; ValueType: none; ValueName: "somora"; Flags: deletevalue dontcreatekey; Tasks: autostart

[Run]
Filename: "{app}\Somora.exe"; Description: "{cm:LaunchProgram,somora}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\Somora.exe"; Parameters: "--remove"; RunOnceId: "remove"; Flags: skipifdoesntexist

[UninstallDelete]
; Updates bring files that the installer never knew.
Type: filesandordirs; Name: "{app}"

[Code]
function IsFirst: Boolean;
begin
  Result := not RegKeyExists(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{7E0B6B0C-5A0D-4C57-9C39-6D2B3B1F5C11}_is1');
end;

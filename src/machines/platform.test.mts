import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRemoteReadAllowed, checkRemoteWriteAllowed } from '../tools/file/policy.ts';
import { checkBlacklist } from '../tools/exec/blacklist.ts';
import { machinePath, normalizeOn } from './index.ts';
import { linkTarget } from './ssh-files.ts';
import type { Machine } from './types.ts';
import { windowsShellIn } from './person-shell.ts';
import { asCommand, normalizeRemote, platformNote, toMixedPath, windowsFolder, cmdThrough, inFolder, psText, isWindowsHome, NOT_THERE, probeCommand, toNativePath, toSftpPath, windowsArg, windowsFromProbe, windowsProgram } from './platform.ts';

const HOME = '/C:/Users/ada';

test('Windows is told by the home its SFTP server names', () => {
  assert.equal(isWindowsHome('/C:/Users/ada'), true);
  assert.equal(isWindowsHome('/d:'), true);
  assert.equal(isWindowsHome('/home/ada'), false);
  assert.equal(isWindowsHome('/Users/ada'), false);
  assert.equal(isWindowsHome('/C:x'), false);
});

test('the shell there answers the probe in its own way', () => {
  assert.deepEqual(windowsFromProbe('5\r\n'), { os: 'windows', shell: 'powershell', exe: 'powershell.exe' });
  assert.deepEqual(windowsFromProbe('7\n'), { os: 'windows', shell: 'powershell', exe: 'pwsh.exe' });
  assert.deepEqual(windowsFromProbe('$PSVersionTable.PSVersion.Major\r\n'), { os: 'windows', shell: 'cmd', exe: 'cmd.exe' });
  assert.deepEqual(windowsFromProbe('.PSVersion.Major\n'), { os: 'windows', shell: 'sh' });
  // A slow or broken answer is no answer: it would be kept as sh.
  assert.equal(windowsFromProbe(''), null);
  assert.equal(windowsFromProbe('Access denied'), null);
});

test('arguments reach a Windows program as they were', () => {
  assert.equal(windowsArg('plain'), 'plain');
  assert.equal(windowsArg(''), '""');
  assert.equal(windowsArg('a b'), '"a b"');
  assert.equal(windowsArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(windowsArg('C:\\my dir\\'), '"C:\\my dir\\\\"');
  assert.equal(windowsArg('a\\"b'), '"a\\\\\\"b"');
  assert.equal(windowsArg('%PATH%'), '%PATH%');
  const line = windowsProgram('rg', ['--json', "it's %PATH% \"x\"", '--', 'C:\\a b\\']);
  const script = Buffer.from(/-EncodedCommand (\S+)$/.exec(line)?.[1] ?? '', 'base64').toString('utf16le');
  assert.ok(line.startsWith('powershell.exe -NoProfile -NonInteractive -EncodedCommand '));
  assert.ok(script.includes(`$i.FileName = ${psText('rg')}`), script);
  assert.ok(script.includes(`$i.Arguments = ${psText('--json "it\'s %PATH% \\"x\\"" -- "C:\\a b\\\\"')}`), script);
  assert.ok(script.includes(`exit ${NOT_THERE}`));
});

test('paths go to the SFTP form and back', () => {
  assert.equal(toSftpPath('C:\\Users\\ada\\x.txt'), '/C:/Users/ada/x.txt');
  assert.equal(toSftpPath('C:/Users/ada/x.txt'), '/C:/Users/ada/x.txt');
  assert.equal(toSftpPath('/C:/Users/ada/x.txt'), '/C:/Users/ada/x.txt');
  assert.equal(toSftpPath('d:'), '/d:');
  assert.equal(toSftpPath('proj\\src\\a.ts'), 'proj/src/a.ts');
  assert.equal(toSftpPath('~/proj'), '~/proj');
  assert.equal(normalizeRemote('/D:/../project'), '/D:/project');
  assert.equal(toMixedPath('/C:/Users/ada/my proj'), 'C:/Users/ada/my proj');
  assert.equal(normalizeRemote('/C:/Users/ada/../../../x/./y'), '/C:/x/y');
  assert.equal(normalizeRemote('/C:'), '/C:/');
  assert.equal(normalizeRemote('/home/ada/../x'), '/home/x');
  assert.equal(toNativePath('/C:/Users/ada/my proj'), 'C:\\Users\\ada\\my proj');
  assert.equal(toNativePath('/C:'), 'C:\\');
  assert.equal(toNativePath('/C:/'), 'C:\\');
});

test('a working folder in front of a command, in the shell there', () => {
  const ps = { os: 'windows', shell: 'powershell', exe: 'powershell.exe' } as const;
  assert.equal(inFolder(ps, "/C:/Users/ada/it’s", 'dir'), `Set-Location -LiteralPath ${psText('C:\\Users\\ada\\it’s')} -ErrorAction Stop; dir`);
  assert.equal(psText("don’t '; Remove-Item x"), "([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('ZG9u4oCZdCAnOyBSZW1vdmUtSXRlbSB4')))");
  assert.equal(inFolder({ os: 'windows', shell: 'cmd', exe: 'cmd.exe' }, '/C:/Users/ada/a b', 'dir'), 'cd /d "C:\\Users\\ada\\a b" || exit 1 & dir');
  assert.match(probeCommand(ps), /whoami; hostname/);
  assert.equal(windowsFolder('/C:/R & D (1)'), 'C:\\R & D (1)');
  for (const bad of ['/C:/x" & calc & "', '/C:/a|b', '/C:/%PATH%/x']) assert.throws(() => windowsFolder(bad), /cannot be a working folder/, bad);
  assert.throws(() => inFolder({ os: 'windows', shell: 'cmd', exe: 'cmd.exe' }, '/C:/x" & calc & "', 'dir'));
  assert.match(probeCommand({ os: 'unix', shell: 'sh' }), /uname -srm/);
  assert.doesNotMatch(probeCommand({ os: 'windows', shell: 'sh' }), /uptime/);
  assert.match(platformNote({ os: 'windows', shell: 'powershell', exe: 'pwsh.exe' }) ?? '', /PowerShell 7/);
  assert.match(platformNote(ps) ?? '', /Windows PowerShell 5\.1/);
  assert.equal(platformNote({ os: 'unix', shell: 'sh' }), null);
});

test('a command is wrapped for the shell there', () => {
  const ps = asCommand({ os: 'windows', shell: 'powershell', exe: 'powershell.exe' }, 'rg x # done');
  const lines = ps.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0] ?? '', /OutputEncoding = \[Text\.Encoding\]::UTF8/);
  assert.match(lines[0] ?? '', /\$ProgressPreference = 'SilentlyContinue'/);
  assert.equal(lines[1], 'rg x # done');
  assert.match(lines[2] ?? '', /exit \$LASTEXITCODE/);
  assert.equal(asCommand({ os: 'windows', shell: 'cmd', exe: 'cmd.exe' }, 'cd /d "C:\\R & D" && echo %PATH%'), 'chcp 65001 >nul & cmd /d /s /c ^"cd /d ^"C:\\R ^& D^" ^&^& echo ^%PATH^%^"');
  assert.equal(cmdThrough('a^b|c<d>e'), 'a^^b^|c^<d^>e');
  assert.equal(asCommand({ os: 'unix', shell: 'sh' }, 'ls'), 'ls');
});

test('the terminal shell starts in the folder whatever is in its name', () => {
  const line = windowsShellIn('powershell.exe', "C:\\Users\\ada\\it's $HOME `x");
  const encoded = /-EncodedCommand (\S+)$/.exec(line)?.[1];
  assert.ok(line.startsWith('powershell.exe -NoLogo -NoExit -EncodedCommand '));
  assert.equal(Buffer.from(encoded ?? '', 'base64').toString('utf16le'), `Set-Location -LiteralPath ${psText("C:\\Users\\ada\\it's $HOME `x")} -ErrorAction SilentlyContinue`);
  assert.equal(windowsShellIn('cmd.exe', 'C:\\R & D (old)'), 'cmd.exe /k cd /d "C:\\R & D (old)"');
});

// Each of these opened C:\Users\<name>\.ssh or C:\ProgramData\ssh through
// the SFTP server of Windows 11 26H2 (OpenSSH for Windows), 2026-12-28.
const SAME_AS_A_STORE = [
  '/C:/Users/ada/.ssh',
  '/C:/Users/ada/.ssh/id_ed25519',
  '/C:/Users/ada/.SSH/ID_ED25519',
  '/c:/users/ada/.ssh/authorized_keys',
  '/C:/Users/ada/.ssh./id_ed25519',
  '/C:/Users/ada/.ssh. ./id_ed25519',
  '/C:/Users/ada/.ssh::$INDEX_ALLOCATION/id_ed25519',
  '/C:/Users/ada/.ssh/id_ed25519::$DATA',
  '/C:/Users/ada/.ssh/id_ed25519.',
  '/C:/Users/ada\\.ssh\\id_ed25519',
  'C:\\Users\\ada\\.ssh\\id_ed25519',
  '/C:/Users/ada/x/../.ssh/id_ed25519',
  '/C:/Users/ada/SSH~1/DUMMY.TXT::$DATA',
  '/C:/Users/ada/SSH~1./id_ed25519',
  '/C:/Users/ada/SSH~1 ::$INDEX_ALLOCATION/id_ed25519',
  '/C:/Users/ADA~1/.ssh/x',
  '/C:/PROGRA~3/ssh/administrators_authorized_keys',
  '/C:/ProgramData/ssh/administrators_authorized_keys',
  '/C:/PROGRAMDATA/SSH./ssh_host_ed25519_key',
  '/C:/Windows/System32/config/SAM',
  '/C:/Users/ada/.aws/Credentials',
  // Names Windows keeps from XP, links to other folders.
  '/C:/Users/All Users/ssh/administrators_authorized_keys',
  '/C:/ProgramData/Application Data/Application Data/ssh/sshd_config',
  '/C:/Documents and Settings/ada/.ssh/id_ed25519',
  '/c:/DOCUMENTS AND SETTINGS./ada/.SSH',
  '/C:/Users/All Users./Application Data/ssh',
  // No drive: the one the home is on.
  '/ProgramData/ssh/administrators_authorized_keys',
  '\\ProgramData\\ssh',
  '/Users/ada/.ssh/id_ed25519',
  // Windows on another drive than the home.
  '/D:/ProgramData/ssh/administrators_authorized_keys',
  '/d:/windows/system32/CONFIG/sam',
];

test('the stores are closed on Windows however the path is written', () => {
  for (const path of SAME_AS_A_STORE) {
    assert.equal(checkRemoteReadAllowed(path, HOME).ok, false, `read ${path}`);
    assert.equal(checkRemoteWriteAllowed(path, HOME).ok, false, `write ${path}`);
  }
});

test('other files on Windows stay open', () => {
  for (const path of [
    '/C:/Users/ada/notes.txt',
    '/C:/Users/ada/.ssh-backup/readme.md',
    '/C:/Users/ada/proj/ssh/config.ts',
    '/C:/Users/ada/a~b/x',
    '/C:/Users/ada/backup~1.txt.old',
    '/C:/ProgramData/somora/x',
    '/C:/Users/All Users/somora/x',
    '/C:/Documents and Settings/ada/notes.txt',
    '/D:/data/ProgramData/ssh/x',
  ]) {
    assert.equal(checkRemoteReadAllowed(path, HOME).ok, true, path);
  }
});

test('Unix machines keep their rules', () => {
  assert.equal(checkRemoteReadAllowed('/home/ada/.ssh/id_ed25519', '/home/ada').ok, false);
  assert.equal(checkRemoteReadAllowed('/home/ada/.SSH/id_ed25519', '/home/ada').ok, true);
  assert.equal(checkRemoteReadAllowed('/home/ada/SSH~1', '/home/ada').ok, true);
});

test('exec: reading a private key is refused in cmd and PowerShell too', () => {
  for (const command of ['type C:\\Users\\ada\\.ssh\\id_ed25519', 'Get-Content $HOME\\.SSH\\ID_RSA', 'gc ~/.ssh/id_ecdsa']) {
    assert.equal(checkBlacklist(command).matched, true, command);
  }
  assert.equal(checkBlacklist('type C:\\Users\\ada\\.ssh\\id_ed25519.pub').matched, false);
});

test('a network path is refused on Windows, kept on Unix', async () => {
  const on = (home: string) => ({ platform: async () => ({ os: 'unix', shell: 'sh' }), home: async () => home }) as unknown as Machine;
  for (const share of ['\\\\server\\share\\x.txt', '//server/share/x.txt']) {
    await assert.rejects(machinePath(on('/C:/Users/ada'), share), /network path/);
  }
  assert.equal(await machinePath(on('/C:/Users/ada'), '\\x\\y'), '/C:/x/y');
  assert.equal(await machinePath(on('/C:/Users/ada'), 'D:\\proj'), '/D:/proj');
  assert.equal(await machinePath(on('/home/ada'), '//srv/x'), '//srv/x');
  // A Unix machine keeps posix rules for a /C: folder.
  assert.equal(await normalizeOn(on('/home/ada'), '/C:/../project'), '/project');
  assert.equal(await normalizeOn(on('/C:/Users/ada'), '/C:/../project'), '/C:/project');
  // File tools: no home, no path (a Windows one would be taken wrongly).
  const noSftp = { platform: async () => ({ os: 'unix', shell: 'sh' }), home: async () => { throw new Error('no sftp'); } } as unknown as Machine;
  assert.equal(await machinePath(noSftp, '/srv/x'), '/srv/x');
  await assert.rejects(machinePath(noSftp, '/srv/x', true), /no sftp/);
});

test('where a Windows symlink leads, from what its SFTP server says', () => {
  const link = '/C:/Users/ada/x/l';
  assert.equal(linkTarget(link, '/C:/Users/ada/x', '/C:/ProgramData'), '/C:/ProgramData');
  assert.equal(linkTarget(link, '/C:/Users/ada/x', '//ProgramData/ssh'), '/C:/ProgramData/ssh');
  assert.equal(linkTarget('/D:/l', '/D:', '//data'), '/D:/data');
  assert.equal(linkTarget(link, '/C:/Users/ada/x', '../Desktop'), '/C:/Users/ada/x/../Desktop');
  assert.throws(() => linkTarget(link, '/C:/Users/ada/x', '///server/share/x'), /network path/);
});

test('remote file tools show Windows paths as C:/x, Unix ones as they are', async () => {
  const { shownOn } = await import('../tools/file/remote.ts');
  const win = { platform: async () => ({ os: 'windows', shell: 'powershell' }), home: async () => '/C:/Users/ada' } as unknown as Machine;
  const nix = { platform: async () => ({ os: 'unix', shell: 'sh' }), home: async () => '/home/ada' } as unknown as Machine;
  const result = { path: '/C:/Users/ada/x.txt', content: '1: /C:/stays', hits: [{ path: '/D:/y', text: '/C:/z' }], files: ['/C:/a'], root: '/C:' };
  assert.deepEqual(await shownOn(win, async () => result), { path: 'C:/Users/ada/x.txt', content: '1: /C:/stays', hits: [{ path: 'D:/y', text: '/C:/z' }], files: ['C:/a'], root: 'C:' });
  assert.deepEqual(await shownOn(nix, async () => result), result);
  await assert.rejects(shownOn(win, async () => { throw new Error("read blocked: '/C:/Users/ada/SSH~1/k' is short"); }), { message: "read blocked: 'C:/Users/ada/SSH~1/k' is short" });
});

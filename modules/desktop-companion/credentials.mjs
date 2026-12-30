import childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join, win32 } from 'node:path';

const prefix = 'dpapi:v1:';
const hexToken = /^[a-f0-9]{64}$/;
const maxProtectedBytes = 16 * 1024;
const canonical = s => s.length > 0 && Buffer.from(s, 'base64').toString('base64') === s;

// Windows PowerShell ships with the .NET Framework DPAPI wrapper. Both the
// plaintext and the protected data travel through pipes, never command arguments.
function dpapi(value, protect) {
  const root = process.env.SystemRoot;
  if (!root || !win32.isAbsolute(root)) return null;
  const shell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$text = [Console]::In.ReadToEnd()',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    protect
      ? '$bytes = [System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($text), $null, $scope)'
      : '$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($text), $null, $scope)',
    protect ? '[Console]::Out.Write([Convert]::ToBase64String($bytes))' : '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))',
  ].join('; ');
  const result = childProcess.spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    input: value, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    timeout: 15000, maxBuffer: maxProtectedBytes,
  });
  return !result.error && result.status === 0 ? result.stdout : null;
}

export function newBridgeToken() {
  const value = randomBytes(32).toString('hex');
  if (process.platform !== 'win32') return value + '\n';
  const wrapped = dpapi(value, true);
  if (!wrapped || wrapped.length <= value.length || !canonical(wrapped) || wrapped.length + prefix.length + 1 > maxProtectedBytes)
    throw new Error('Cannot protect bridge token. Check Windows PowerShell and DPAPI CurrentUser access.');
  return prefix + wrapped + '\n';
}

function token(path) {
  let fd;
  try {
    const file = lstatSync(path);
    if (!file.isFile()) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (process.platform === 'win32') {
      if (st.dev !== file.dev || st.ino !== file.ino || st.size > maxProtectedBytes) return null;
      const line = readFileSync(fd, 'utf8').replace(/\r?\n$/, '');
      if (!line.startsWith(prefix)) return null;
      const wrapped = line.slice(prefix.length);
      if (!canonical(wrapped)) return null;
      const clear = dpapi(wrapped, false);
      return clear && hexToken.test(clear) ? clear : null;
    }
    if ((st.mode & 0o777) !== 0o600) return null;
    const value = readFileSync(fd, 'utf8').trim();
    // A protected file copied from Windows must never itself become a bearer token.
    return value.length >= 32 && !value.startsWith('dpapi:') ? value : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// The desktop credential starts the shared bridge, even for a room-only user.
// An absent or reused room credential disables just the room endpoints.
export function bridgeCredentials(home, desktopFile = join(home, 'desktop-pet.token')) {
  const desktop = token(desktopFile);
  const room = token(join(home, 'room-voice.token'));
  const duplicate = !!room && room === desktop;
  return { desktop, room: duplicate ? null : room, duplicate };
}

'use strict';

/*
 * Power SK local Windows agent
 * WebRTC data-channel host using PeerJS signaling.
 * The peer ID is public routing information; the one-run access key is the secret.
 * No HTTP listener, port forwarding, startup persistence, or TURN relay is created.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const Peer = require('peerjs-on-node').Peer;

if (process.platform !== 'win32') {
  console.error('Power SK host is currently designed for Windows.');
  process.exit(1);
}

const ACCESS_KEY = crypto.randomBytes(24).toString('base64url');
const MAX_TRANSFER = 25 * 1024 * 1024;
const CHUNK_SIZE = 32 * 1024;
const STUN_ONLY = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
let activeConnection = null;
const uploadTransfers = new Map();

function log(message) {
  const stamp = new Date().toLocaleTimeString();
  console.log(`[${stamp}] ${message}`);
}

function send(conn, payload) {
  if (!conn || !conn.open) return false;
  try {
    conn.send(payload);
    return true;
  } catch (error) {
    log(`Send error: ${error.message}`);
    return false;
  }
}

function respond(conn, requestId, type, data = {}) {
  send(conn, { type, requestId, ...data });
}

function decodeB64Utf8(value) {
  return Buffer.from(value, 'base64').toString('utf8');
}

function runPowerShell(script, timeout = 20000, maxBuffer = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout, maxBuffer, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message || 'PowerShell command failed').trim();
          reject(new Error(detail.slice(0, 5000)));
          return;
        }
        resolve((stdout || '').trim());
      }
    );
  });
}

function getPowerShellString(value) {
  return Buffer.from(String(value), 'utf8').toString('base64');
}

function getPath(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('A file path is required.');
  return path.resolve(value.trim());
}

async function listDirectory(conn, requestId, requestedPath) {
  try {
    const target = getPath(requestedPath || os.homedir());
    const entries = await fs.promises.readdir(target, { withFileTypes: true });
    const items = [];
    const visibleEntries = entries.slice(0, 100);
    for (const entry of visibleEntries) {
      const fullPath = path.join(target, entry.name);
      try {
        const stat = await fs.promises.stat(fullPath);
        items.push({
          name: entry.name,
          path: fullPath,
          isDirectory: entry.isDirectory(),
          size: stat.size,
          modified: stat.mtime.toISOString()
        });
      } catch (_) {
        items.push({ name: entry.name, path: fullPath, isDirectory: entry.isDirectory(), size: 0, modified: '' });
      }
    }
    items.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
    respond(conn, requestId, 'list-result', {
      path: target,
      parent: path.dirname(target) === target ? null : path.dirname(target),
      total: entries.length,
      truncated: entries.length > visibleEntries.length,
      items
    });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Cannot browse this location: ${error.message}` });
  }
}

async function downloadFile(conn, requestId, requestedPath) {
  const transferId = crypto.randomUUID();
  try {
    const target = getPath(requestedPath);
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) throw new Error('Select a file, not a folder.');
    if (stat.size > MAX_TRANSFER) throw new Error('This prototype limits each transfer to 25 MB.');
    send(conn, { type: 'download-start', requestId, transferId, name: path.basename(target), size: stat.size });
    const stream = fs.createReadStream(target, { highWaterMark: CHUNK_SIZE });
    let index = 0;
    for await (const chunk of stream) {
      if (!send(conn, { type: 'download-chunk', transferId, index: index++, data: chunk.toString('base64') })) {
        throw new Error('Connection closed during download.');
      }
      // Small pacing interval prevents a large file from flooding the data channel queue.
      await new Promise(resolve => setTimeout(resolve, 4));
    }
    send(conn, { type: 'download-end', requestId, transferId });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Download failed: ${error.message}` });
  }
}

async function startUpload(conn, message) {
  const { requestId, transferId, directory, name, size } = message;
  try {
    if (typeof transferId !== 'string' || transferId.length > 100) throw new Error('Invalid transfer ID.');
    if (!Number.isFinite(size) || size < 0 || size > MAX_TRANSFER) throw new Error('Upload limit is 25 MB.');
    const targetDirectory = getPath(directory || os.homedir());
    const safeName = path.basename(String(name || 'upload.bin')).replace(/[\\/:*?"<>|]/g, '_');
    if (!safeName || safeName === '.' || safeName === '..') throw new Error('Invalid file name.');
    await fs.promises.access(targetDirectory, fs.constants.W_OK);
    const targetPath = path.join(targetDirectory, safeName);
    const tempPath = `${targetPath}.power-sk-${crypto.randomBytes(5).toString('hex')}.part`;
    const stream = fs.createWriteStream(tempPath, { flags: 'wx' });
    uploadTransfers.set(transferId, { stream, tempPath, targetPath, size, received: 0, requestId, conn });
    respond(conn, requestId, 'upload-ready', { transferId, name: safeName });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Upload could not start: ${error.message}` });
  }
}

async function writeUploadChunk(conn, message) {
  const transfer = uploadTransfers.get(message.transferId);
  if (!transfer || transfer.conn !== conn) return;
  try {
    const buffer = Buffer.from(String(message.data || ''), 'base64');
    if (transfer.received + buffer.length > transfer.size || transfer.received + buffer.length > MAX_TRANSFER) {
      throw new Error('Upload size exceeded the announced limit.');
    }
    transfer.received += buffer.length;
    if (!transfer.stream.write(buffer)) {
      await new Promise((resolve, reject) => {
        transfer.stream.once('drain', resolve);
        transfer.stream.once('error', reject);
      });
    }
  } catch (error) {
    uploadTransfers.delete(message.transferId);
    transfer.stream.destroy();
    fs.promises.rm(transfer.tempPath, { force: true }).catch(() => {});
    respond(conn, transfer.requestId, 'operation-error', { message: `Upload failed: ${error.message}` });
  }
}

async function finishUpload(conn, message) {
  const transfer = uploadTransfers.get(message.transferId);
  if (!transfer || transfer.conn !== conn) return;
  uploadTransfers.delete(message.transferId);
  try {
    await new Promise((resolve, reject) => {
      transfer.stream.once('finish', resolve);
      transfer.stream.once('error', reject);
      transfer.stream.end();
    });
    if (transfer.received !== transfer.size) throw new Error('The received file size did not match.');
    await fs.promises.rename(transfer.tempPath, transfer.targetPath);
    respond(conn, transfer.requestId, 'upload-complete', { path: transfer.targetPath });
  } catch (error) {
    await fs.promises.rm(transfer.tempPath, { force: true }).catch(() => {});
    respond(conn, transfer.requestId, 'operation-error', { message: `Upload could not be saved: ${error.message}` });
  }
}

async function captureScreen(conn, requestId) {
  const script = String.raw`
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
if ($bounds.Width -lt 1 -or $bounds.Height -lt 1) { throw 'No interactive desktop is available.' }
$source = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$graphics = [System.Drawing.Graphics]::FromImage($source)
$graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $source.Size)
$maxWidth = 1440
$scale = [Math]::Min(1.0, $maxWidth / [double]$bounds.Width)
$width = [Math]::Max(1, [int]($bounds.Width * $scale))
$height = [Math]::Max(1, [int]($bounds.Height * $scale))
$preview = New-Object System.Drawing.Bitmap($width, $height)
$g2 = [System.Drawing.Graphics]::FromImage($preview)
$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g2.DrawImage($source, 0, 0, $width, $height)
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$params = New-Object System.Drawing.Imaging.EncoderParameters(1)
$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]58)
$memory = New-Object System.IO.MemoryStream
$preview.Save($memory, $codec, $params)
[Console]::WriteLine([Convert]::ToBase64String($memory.ToArray()))
$memory.Dispose(); $g2.Dispose(); $preview.Dispose(); $graphics.Dispose(); $source.Dispose()
`;
  try {
    const base64 = await runPowerShell(script, 25000, 15 * 1024 * 1024);
    const imageBytes = Buffer.from(base64, 'base64');
    const transferId = requestId;
    send(conn, { type: 'screenshot-start', requestId, transferId, size: imageBytes.length, capturedAt: new Date().toISOString() });
    const chunkSize = 24 * 1024;
    for (let offset = 0, index = 0; offset < imageBytes.length; offset += chunkSize, index++) {
      if (!send(conn, { type: 'screenshot-chunk', transferId, index, data: imageBytes.subarray(offset, offset + chunkSize).toString('base64') })) {
        throw new Error('Connection closed during screen transfer.');
      }
      await new Promise(resolve => setTimeout(resolve, 3));
    }
    send(conn, { type: 'screenshot-end', requestId, transferId });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Screen capture failed: ${error.message}` });
  }
}

async function remoteMouse(conn, requestId, nx, ny, button = 'left') {
  const x = Math.max(0, Math.min(1, Number(nx)));
  const y = Math.max(0, Math.min(1, Number(ny)));
  const right = button === 'right' ? '$right = $true' : '$right = $false';
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PowerSKMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  public static void Click(int x, int y, bool right) {
    SetCursorPos(x, y);
    if (right) { mouse_event(0x0008,0,0,0,UIntPtr.Zero); mouse_event(0x0010,0,0,0,UIntPtr.Zero); }
    else { mouse_event(0x0002,0,0,0,UIntPtr.Zero); mouse_event(0x0004,0,0,0,UIntPtr.Zero); }
  }
}
'@
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$px = $b.Left + [int]((${x.toFixed(6)}) * $b.Width)
$py = $b.Top + [int]((${y.toFixed(6)}) * $b.Height)
${right}
[PowerSKMouse]::Click($px, $py, $right)
`;
  try {
    await runPowerShell(script, 15000, 1024 * 1024);
    respond(conn, requestId, 'action-complete', { message: 'Mouse click sent.' });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Mouse action failed: ${error.message}` });
  }
}

async function typeText(conn, requestId, textValue) {
  if (typeof textValue !== 'string' || textValue.length > 2000) {
    respond(conn, requestId, 'operation-error', { message: 'Text must be under 2,000 characters.' });
    return;
  }
  const textB64 = getPowerShellString(textValue);
  const script = `
Add-Type -AssemblyName System.Windows.Forms
$value = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${textB64}'))
$escaped = $value -replace '([+^%~(){}\\[\\]])', '{$1}'
[System.Windows.Forms.SendKeys]::SendWait($escaped)
`;
  try {
    await runPowerShell(script, 15000, 1024 * 1024);
    respond(conn, requestId, 'action-complete', { message: 'Text sent.' });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Keyboard input failed: ${error.message}` });
  }
}

async function sendKey(conn, requestId, key) {
  const keys = {
    ENTER: '{ENTER}', TAB: '{TAB}', ESC: '{ESC}', BACKSPACE: '{BACKSPACE}', DELETE: '{DELETE}',
    SPACE: ' ', UP: '{UP}', DOWN: '{DOWN}', LEFT: '{LEFT}', RIGHT: '{RIGHT}',
    HOME: '{HOME}', END: '{END}', PAGEUP: '{PGUP}', PAGEDOWN: '{PGDN}',
    CTRL_A: '^a', CTRL_C: '^c', CTRL_V: '^v', ALT_F4: '%{F4}'
  };
  const sequence = keys[String(key || '').toUpperCase()];
  if (!sequence) {
    respond(conn, requestId, 'operation-error', { message: 'Unsupported key.' });
    return;
  }
  const b64 = getPowerShellString(sequence);
  const script = `Add-Type -AssemblyName System.Windows.Forms; $k=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); [System.Windows.Forms.SendKeys]::SendWait($k)`;
  try {
    await runPowerShell(script, 15000, 1024 * 1024);
    respond(conn, requestId, 'action-complete', { message: `Key ${key} sent.` });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Key action failed: ${error.message}` });
  }
}

function runCommand(conn, requestId, command, cwd) {
  if (typeof command !== 'string' || !command.trim() || command.length > 8000) {
    respond(conn, requestId, 'operation-error', { message: 'Enter a command under 8,000 characters.' });
    return;
  }
  let workingDirectory;
  try { workingDirectory = cwd ? getPath(cwd) : os.homedir(); }
  catch (error) { respond(conn, requestId, 'operation-error', { message: error.message }); return; }

  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    cwd: workingDirectory,
    windowsHide: true,
    env: process.env
  });
  let stdout = '';
  let stderr = '';
  const trimOutput = value => value.length > 20000 ? value.slice(-20000) : value;
  child.stdout.on('data', chunk => { stdout = trimOutput(stdout + chunk.toString('utf8')); });
  child.stderr.on('data', chunk => { stderr = trimOutput(stderr + chunk.toString('utf8')); });
  const timer = setTimeout(() => child.kill(), 30000);
  child.on('error', error => {
    clearTimeout(timer);
    respond(conn, requestId, 'exec-result', { stdout, stderr: error.message, exitCode: -1, timedOut: false });
  });
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    respond(conn, requestId, 'exec-result', {
      stdout,
      stderr,
      exitCode: code === null ? -1 : code,
      timedOut: signal === 'SIGTERM' || signal === 'SIGKILL'
    });
  });
}

async function openPath(conn, requestId, requestedPath) {
  try {
    const target = getPath(requestedPath);
    const encoded = getPowerShellString(target);
    await runPowerShell(`$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); Start-Process -LiteralPath $p`, 15000, 1024 * 1024);
    respond(conn, requestId, 'action-complete', { message: `Opened: ${target}` });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Could not open item: ${error.message}` });
  }
}

async function createFolder(conn, requestId, directory, name) {
  try {
    const parent = getPath(directory);
    const safeName = path.basename(String(name || '').trim());
    if (!safeName || safeName === '.' || safeName === '..') throw new Error('Enter a valid folder name.');
    const target = path.join(parent, safeName);
    await fs.promises.mkdir(target);
    respond(conn, requestId, 'action-complete', { message: `Folder created: ${target}` });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Could not create folder: ${error.message}` });
  }
}

async function deleteItem(conn, requestId, requestedPath) {
  try {
    const target = getPath(requestedPath);
    const stat = await fs.promises.lstat(target);
    if (stat.isDirectory()) await fs.promises.rmdir(target); // Only empty folders; no recursive deletion.
    else await fs.promises.unlink(target);
    respond(conn, requestId, 'action-complete', { message: `Deleted: ${target}` });
  } catch (error) {
    respond(conn, requestId, 'operation-error', { message: `Could not delete item: ${error.message}` });
  }
}

async function handleMessage(conn, message) {
  if (!message || typeof message !== 'object') return;
  const state = activeConnection;
  if (!state || state.conn !== conn) return;

  if (!state.authenticated) {
    if (message.type !== 'auth' || typeof message.proof !== 'string') return;
    const expected = crypto.createHmac('sha256', ACCESS_KEY).update(state.nonce).digest('hex');
    const supplied = Buffer.from(message.proof, 'hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    if (supplied.length !== expectedBuffer.length || !crypto.timingSafeEqual(supplied, expectedBuffer)) {
      log(`Rejected failed authentication from peer ${conn.peer || 'unknown'}.`);
      send(conn, { type: 'auth-failed', message: 'Access key was not accepted.' });
      setTimeout(() => conn.close(), 250);
      return;
    }
    state.authenticated = true;
    log(`Authenticated remote session from peer ${conn.peer || 'unknown'}.`);
    send(conn, {
      type: 'ready',
      device: {
        hostname: os.hostname(),
        username: os.userInfo().username,
        platform: `${os.type()} ${os.release()}`,
        architecture: os.arch(),
        home: os.homedir(),
        uptime: os.uptime()
      }
    });
    return;
  }

  const requestId = message.requestId;
  switch (message.type) {
    case 'list': await listDirectory(conn, requestId, message.path); break;
    case 'download': await downloadFile(conn, requestId, message.path); break;
    case 'upload-start': await startUpload(conn, message); break;
    case 'upload-chunk': await writeUploadChunk(conn, message); break;
    case 'upload-end': await finishUpload(conn, message); break;
    case 'open': await openPath(conn, requestId, message.path); break;
    case 'mkdir': await createFolder(conn, requestId, message.directory, message.name); break;
    case 'delete': await deleteItem(conn, requestId, message.path); break;
    case 'exec': runCommand(conn, requestId, message.command, message.cwd); break;
    case 'screenshot': await captureScreen(conn, requestId); break;
    case 'mouse-click': await remoteMouse(conn, requestId, message.x, message.y, message.button); break;
    case 'type-text': await typeText(conn, requestId, message.text); break;
    case 'key': await sendKey(conn, requestId, message.key); break;
    case 'ping': respond(conn, requestId, 'pong', { timestamp: Date.now() }); break;
    default: respond(conn, requestId, 'operation-error', { message: 'Unknown Power SK operation.' });
  }
}

function cleanUploadsFor(conn) {
  for (const [id, transfer] of uploadTransfers.entries()) {
    if (transfer.conn === conn) {
      transfer.stream.destroy();
      fs.promises.rm(transfer.tempPath, { force: true }).catch(() => {});
      uploadTransfers.delete(id);
    }
  }
}

function main() {
  console.log('');
  console.log('============================================================');
  console.log('                         POWER SK');
  console.log('               DIRECT P2P WINDOWS HOST');
  console.log('============================================================');
  console.log('');
  console.log('Starting the WebRTC peer. Keep this window open.');
  console.log('No inbound listening port or TURN relay is being opened.');
  console.log('');

  // This is a PeerJS-compatible Node port using wrtc for Windows desktop hosting.
  // The browser side uses the matching PeerJS 1.3.2 data-channel protocol.
  const peer = new Peer(undefined, {
    host: '0.peerjs.com',
    port: 443,
    path: '/',
    secure: true,
    key: 'peerjs',
    config: STUN_ONLY,
    debug: 1
  });

  peer.on('open', id => {
    console.log('P2P HOST ONLINE');
    console.log('');
    console.log(`PEER ID    : ${id}`);
    console.log(`ACCESS KEY : ${ACCESS_KEY}`);
    console.log('');
    console.log('On your remote device, open https://power-sk.pages.dev');
    console.log('Enter the Peer ID and Access Key shown above.');
    console.log('');
    console.log('The browser connects directly over WebRTC when NAT allows.');
    console.log('This is direct-only: restrictive networks may fail to connect.');
    console.log('Press CTRL+C to stop Power SK and invalidate this key.');
    console.log('');
    log('Waiting for one authenticated browser connection...');
  });

  peer.on('connection', conn => {
    if (activeConnection) {
      log('A second incoming peer was rejected because one session is already active.');
      conn.close();
      return;
    }
    const nonce = crypto.randomBytes(32).toString('hex');
    activeConnection = { conn, nonce, authenticated: false };
    conn.on('open', () => {
      log(`Incoming peer connection: ${conn.peer || 'unknown'}; waiting for authentication.`);
      send(conn, { type: 'challenge', nonce });
    });
    conn.on('data', message => {
      Promise.resolve(handleMessage(conn, message)).catch(error => {
        log(`Request error: ${error.message}`);
        respond(conn, message && message.requestId, 'operation-error', { message: error.message });
      });
    });
    conn.on('close', () => {
      cleanUploadsFor(conn);
      if (activeConnection && activeConnection.conn === conn) activeConnection = null;
      log('Remote session disconnected.');
    });
    conn.on('error', error => log(`Connection error: ${error.message}`));
  });

  peer.on('disconnected', () => log('PeerJS signaling disconnected. Existing direct sessions may remain until closed.'));
  peer.on('error', error => log(`Peer error (${error.type || 'unknown'}): ${error.message}`));

  const shutdown = () => {
    log('Stopping Power SK host and closing peer connections...');
    try { if (activeConnection) activeConnection.conn.close(); } catch (_) {}
    try { peer.destroy(); } catch (_) {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();

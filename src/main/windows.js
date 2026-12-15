'use strict';

const { execFile } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { gzipSync } = require('node:zlib');

const execFileAsync = promisify(execFile);
const windowsRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
const systemExecutable = name => path.join(windowsRoot, 'System32', name);
const powershellExecutable = systemExecutable('WindowsPowerShell/v1.0/powershell.exe');
const applicationRoot = path.resolve(__dirname, '../..');
const helperDirectory = path.basename(applicationRoot).toLowerCase() === 'app.asar'
  ? path.dirname(applicationRoot)
  : path.join(applicationRoot, 'build');
const helperExecutable = path.join(helperDirectory, 'cleardrive-windows.exe');

async function runPowerShell(script, options = {}) {
  const source = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n' + script;
  const encoded = Buffer.from(source, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync(powershellExecutable, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded,
  ], { windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024, ...options });
  return stdout.toString().replace(/^\uFEFF/, '').trim();
}

async function runWindowsHelper(command, args = [], options = {}) {
  const { stdout } = await execFileAsync(helperExecutable, [command, ...args], {
    windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  return JSON.parse(stdout);
}

async function runWindowsScript(scriptName, expression) {
  const scriptPath = path.join(__dirname, scriptName);
  const src = await readFile(scriptPath, 'utf8');
  // Keep the nested Base64 payload below the Windows process command-line limit.
  const encodedSource = gzipSync(src).toString('base64');
  return JSON.parse(await runPowerShell(
    "$ErrorActionPreference = 'Stop'\n" +
    "$compressed = [IO.MemoryStream]::new([Convert]::FromBase64String('" + encodedSource + "'))\n" +
    "$gzip = [IO.Compression.GZipStream]::new($compressed, [IO.Compression.CompressionMode]::Decompress)\n" +
    "$reader = [IO.StreamReader]::new($gzip, [Text.Encoding]::UTF8)\n" +
    "$src = $reader.ReadToEnd()\n" +
    "$reader.Dispose()\n" +
    "Add-Type -TypeDefinition $src -ReferencedAssemblies @('System.dll','System.Core.dll','System.Web.Extensions.dll')\n" +
    expression
  ));
}

module.exports = { windowsRoot, systemExecutable, powershellExecutable, helperExecutable, runPowerShell, runWindowsHelper, runWindowsScript };

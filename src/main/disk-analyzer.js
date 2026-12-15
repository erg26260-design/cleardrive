'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createInterface } = require('readline');
const { Worker } = require('worker_threads');
const { helperExecutable, powershellExecutable } = require('./windows');

const bootScript = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$diskScanSource = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
Add-Type -TypeDefinition $diskScanSource -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.Web.Extensions.dll')
[ClearDriveDiskScan]::Run()
`;

let connection;
let latestRoot;
let latestDirectory;
let scanning = false;
let nextRequestId = 0;

class ConnectionError extends Error {}

function connect(useWindowsScanner) {
  const pending = new Map();
  let send;
  let close;
  let connectionError;

  function onMessage({ id, type, value }) {
    const request = pending.get(id);
    if (!request) return;
    if (type === 'progress') {
      request.onProgress?.(value);
      return;
    }
    pending.delete(id);
    if (type === 'error') request.reject(new Error(value));
    else request.resolve(value);
  }

  function onConnectionLost() {
    if (connectionError) return;
    connectionError = new ConnectionError('磁盘扫描进程已退出，请重新分析。');
    for (const request of pending.values()) request.reject(connectionError);
    pending.clear();
  }

  if (useWindowsScanner) {
    const compiled = fs.existsSync(helperExecutable);
    const command = compiled ? ['disk'] : ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(bootScript, 'utf16le').toString('base64')];
    const helper = spawn(compiled ? helperExecutable : powershellExecutable, command, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    helper.on('error', onConnectionLost);
    helper.on('exit', onConnectionLost);
    helper.stdin.on('error', onConnectionLost);
    helper.stderr.resume();
    const lines = createInterface({ input: helper.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      onMessage(message);
    });
    if (!compiled) {
      const source = fs.readFileSync(path.join(__dirname, 'disk-scan-windows.cs'));
      helper.stdin.write(`${source.toString('base64')}\n`);
    }
    send = ({ id, action, dirPath }) => {
      helper.stdin.write(`${id}\t${action}\t${Buffer.from(dirPath).toString('base64')}\n`);
    };
    close = () => helper.kill();
  } else {
    const worker = new Worker(path.join(__dirname, 'disk-scan-worker.js'));
    worker.on('message', onMessage);
    worker.on('error', onConnectionLost);
    worker.on('exit', onConnectionLost);
    send = request => worker.postMessage(request);
    close = () => worker.terminate();
  }

  return {
    get failed() { return Boolean(connectionError); },
    request(action, dirPath, onProgress) {
      return new Promise((resolve, reject) => {
        if (connectionError) {
          reject(connectionError);
          return;
        }
        const id = ++nextRequestId;
        pending.set(id, { resolve, reject, onProgress });
        try {
          send({ id, action, dirPath });
        } catch {
          onConnectionLost();
        }
      });
    },
    close() {
      onConnectionLost();
      close();
    },
  };
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let unit = 0;
  let size = bytes / 1024;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size.toFixed(1)} ${units[unit]}`;
}

const nameOrder = new Intl.Collator('zh-CN', { numeric: true });

function formatDirectory(directory) {
  directory.items.sort((a, b) => b.bytes - a.bytes || nameOrder.compare(a.name, b.name));
  for (const item of directory.items) item.sizeStr = formatSize(item.bytes);
  return { ...directory, sizeStr: formatSize(directory.bytes) };
}

async function startScan(rootPath, onProgress) {
  if (scanning) throw new Error('已有磁盘分析正在进行。');
  if (typeof rootPath !== 'string' || !/^[A-Za-z]:[\\/]$/.test(rootPath)) {
    throw new Error('请选择本机磁盘盘符。');
  }

  const root = path.win32.parse(rootPath.toUpperCase()).root.replace('/', '\\');
  scanning = true;
  latestRoot = undefined;
  latestDirectory = undefined;
  try {
    onProgress?.({ path: root, count: 0, scannedDirs: 0, skipped: 0, phase: 'scanning' });
    if (!connection || connection.failed) connection = connect(true);
    const active = connection;
    let result;
    try {
      result = await active.request('scan', root, onProgress);
    } catch (error) {
      if (!(error instanceof ConnectionError) || connection !== active) throw error;
      active.close();
      connection = connect(false);
      result = await connection.request('scan', root, onProgress);
    }
    latestRoot = root;
    latestDirectory = formatDirectory(result);
    return latestDirectory;
  } finally {
    scanning = false;
  }
}

async function readDirectory(dirPath) {
  if (scanning || !latestRoot || !connection || connection.failed) {
    throw new Error('请先完成磁盘分析。');
  }
  if (typeof dirPath !== 'string' || !dirPath.startsWith(latestRoot)) {
    throw new Error('目录不在本次分析结果中。');
  }
  if (latestDirectory?.path === dirPath) return latestDirectory;
  const directory = formatDirectory(await connection.request('read', dirPath));
  latestDirectory = directory;
  return directory;
}

function dispose() {
  connection?.close();
  connection = undefined;
  latestRoot = undefined;
  latestDirectory = undefined;
}

module.exports = { startScan, readDirectory, dispose };

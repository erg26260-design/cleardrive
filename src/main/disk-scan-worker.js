'use strict';

const fs = require('fs');
const path = require('path');
const { parentPort } = require('worker_threads');

let folders;

function createFolder(dirPath, name) {
  return { name, path: dirPath, isDir: true, bytes: 0, count: 0, skipped: 0, children: [], readable: false };
}

function scan(rootPath, report) {
  folders = undefined;
  const root = createFolder(rootPath, rootPath);
  const ordered = [root];
  const index = new Map();
  let count = 0;
  let skipped = 0;
  let lastReport = Date.now();

  for (let i = 0; i < ordered.length; i++) {
    const folder = ordered[i];
    index.set(folder.path, folder);
    try {
      const entries = fs.readdirSync(folder.path, { withFileTypes: true });
      folder.readable = true;
      for (const entry of entries) {
        const fullPath = path.join(folder.path, entry.name);
        if (entry.isDirectory()) {
          const child = createFolder(fullPath, entry.name);
          folder.children.push(child);
          ordered.push(child);
          continue;
        }
        try {
          const file = fs.lstatSync(fullPath);
          if (file.isFile()) {
            folder.bytes += file.size;
            folder.count++;
          } else folder.skipped++;
        } catch {
          folder.skipped++;
        }
      }
    } catch {
      if (i === 0) throw new Error(`无法读取磁盘 ${rootPath}`);
      folder.skipped++;
    }
    count += folder.count;
    skipped += folder.skipped;
    const now = Date.now();
    if (now - lastReport >= 300) {
      lastReport = now;
      report({ path: folder.path, count, scannedDirs: i + 1, skipped, phase: 'scanning' });
    }
  }

  for (let i = ordered.length - 1; i >= 0; i--) {
    const folder = ordered[i];
    for (const child of folder.children) {
      folder.bytes += child.bytes;
      folder.count += child.count;
      folder.skipped += child.skipped;
    }
  }
  folders = index;
  report({ path: rootPath, count: root.count, scannedDirs: ordered.length, skipped: root.skipped, phase: 'complete' });
  return root;
}

function readDirectory({ path: dirPath, bytes, count, skipped, children, readable }) {
  const items = children.map(({ name, path, isDir, bytes, count, skipped }) => ({ name, path, isDir, bytes, count, skipped }));
  if (readable) {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(dirPath, entry.name);
      try {
        const file = fs.lstatSync(fullPath);
        if (file.isFile()) items.push({ name: entry.name, path: fullPath, isDir: false, bytes: file.size, count: 1, skipped: 0 });
      } catch {
        // Files can disappear between enumeration and reading their sizes.
      }
    }
  }
  return { path: dirPath, items, bytes, count, skipped };
}

parentPort.on('message', ({ id, action, dirPath }) => {
  const send = (type, value) => parentPort.postMessage({ id, type, value });
  try {
    const folder = action === 'scan' ? scan(dirPath, progress => send('progress', progress)) : folders?.get(dirPath);
    if (!folder) throw new Error('目录不在本次分析结果中。');
    send('result', readDirectory(folder));
  } catch (error) {
    send('error', error.message);
  }
});

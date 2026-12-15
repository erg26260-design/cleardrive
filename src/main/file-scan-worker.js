'use strict';

const fs = require('node:fs');
const { open } = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createInterface } = require('node:readline');
const { parentPort, workerData } = require('node:worker_threads');
const duplicatePolicy = require('./duplicate-scan-policy.json');
const { runWindowsScript } = require('./windows');

const { kind, minimumSize, roots, helperExecutable } = workerData;
const duplicates = kind === 'dup';
const selectedDirectory = roots.length === 1 && roots[0] !== path.parse(roots[0]).root;
const sampleLength = 8192;
const stats = { scannedFiles: 0, skipped: 0, failedRoots: [] };
let lastProgress = 0;

function directlyOnDrive(directory) {
  return /^[a-z]:\\$/i.test(directory);
}

function report(phase, force = false, pct, detail = '') {
  const now = Date.now();
  if (!force && now - lastProgress < 300) return;
  lastProgress = now;
  const messages = {
    scanning: '正在扫描' + (selectedDirectory ? '选定目录' : '本地磁盘') + '，已检查 ' +
      stats.scannedFiles.toLocaleString('zh-CN') + ' 个文件…',
    sampling: '正在筛选大小相同的文件' + detail,
    hashing: '正在校验完整文件内容' + detail,
    done: '扫描完成',
  };
  parentPort.postMessage({ progress: { kind, phase, pct, message: messages[phase], ...stats, roots } });
}

function useNativeInventory(onFile, onGroup) {
  return new Promise((resolve, reject) => {
    const helper = spawn(helperExecutable, ['scan-files', kind, String(minimumSize), ...roots], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: helper.stdout, crlfDelay: Infinity });
    let complete = false;
    lines.on('line', line => {
      try {
        const data = JSON.parse(line);
        if (data.type === 'files' || data.type === 'group') {
          const groupFiles = [];
          for (const [directory, name, size, modified] of data.files) {
            const entry = { name, path: path.join(directory, name), size, modified };
            if (data.type === 'group') groupFiles.push(entry);
            else onFile(entry);
          }
          if (data.type === 'group') onGroup(toDuplicateGroup(data.hash, groupFiles));
        } else if (data.type === 'progress' || data.type === 'done') {
          stats.scannedFiles = data.scannedFiles;
          stats.skipped = data.skipped;
          if (data.type === 'done') {
            stats.failedRoots = data.failedRoots;
            complete = true;
          } else {
            const phase = data.phase || 'scanning';
            const detail = data.totalFiles
              ? '（' + data.checkedFiles.toLocaleString('zh-CN') + ' / ' + data.totalFiles.toLocaleString('zh-CN') + '）'
              : '…';
            report(phase, data.checkedFiles === 0, data.pct, detail);
          }
        }
      } catch (error) {
        reject(error);
        helper.kill();
      }
    });
    helper.on('error', reject);
    helper.on('close', code => {
      if (code === 0 && complete) resolve();
      else reject(new Error('Windows 文件枚举未完成。'));
    });
  });
}

async function getDuplicateFilter() {
  const extensions = new Set(duplicatePolicy.extensions);
  const excludedNames = new Set(duplicatePolicy.excludedDirectoryNames);
  const excludedDriveNames = new Set(duplicatePolicy.excludedDriveDirectories);
  const excludedPaths = new Set(duplicatePolicy.systemDirectoryVariables
    .map(variable => process.env[variable]).filter(Boolean).map(directory => path.resolve(directory).toLowerCase()));
  if (process.platform === 'win32') {
    try {
      const directories = await runWindowsScript('windows-inventory.cs',
        '[ClearDriveWindowsInventory]::Query("installed-directories")');
      for (const directory of directories) excludedPaths.add(directory.toLowerCase());
    } catch {}
  }
  const excludesFolder = (folder, name, directlyOnDrive) => excludedNames.has(name.toLowerCase()) ||
    (directlyOnDrive && excludedDriveNames.has(name.toLowerCase())) || excludedPaths.has(folder.toLowerCase());
  return {
    includesFile: name => extensions.has(path.extname(name).toLowerCase()),
    excludesFolder,
    excludesRoot(root) {
      for (let folder = root; folder !== path.parse(folder).root; folder = path.dirname(folder)) {
        const parent = path.dirname(folder);
        if (excludesFolder(folder, path.basename(folder), directlyOnDrive(parent))) return true;
      }
      return false;
    },
  };
}

function useNodeInventory(onFile, filter) {
  const pending = roots.map(root => ({ root, isRoot: true }));
  while (pending.length) {
    const { root, isRoot } = pending.pop();
    let entries;
    try {
      if (isRoot) {
        if (!fs.lstatSync(root).isDirectory()) throw new Error('无法读取目录');
        if (filter?.excludesRoot(root)) continue;
      }
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      stats.skipped++;
      if (isRoot) stats.failedRoots.push(root);
      continue;
    }
    const atDriveRoot = directlyOnDrive(root);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const child = path.join(root, entry.name);
        if (!filter?.excludesFolder(child, entry.name, atDriveRoot)) pending.push({ root: child, isRoot: false });
      } else if (entry.isFile()) {
        if (filter && !filter.includesFile(entry.name)) continue;
        const fullPath = path.join(root, entry.name);
        try {
          const stat = fs.lstatSync(fullPath);
          if (!stat.isFile()) {
            stats.skipped++;
            continue;
          }
          stats.scannedFiles++;
          if (stat.size >= minimumSize) {
            onFile({ name: entry.name, path: fullPath, size: stat.size, modified: Math.trunc(stat.mtimeMs) });
          }
        } catch {
          stats.skipped++;
        }
      } else {
        stats.skipped++;
      }
    }
    report('scanning');
  }
}

function addToBucket(buckets, key, file) {
  const bucket = buckets.get(key);
  if (bucket) bucket.push(file);
  else buckets.set(key, [file]);
}

function removeSingletons(buckets) {
  for (const [key, files] of buckets) {
    if (files.length < 2) buckets.delete(key);
  }
}

async function readExact(handle, buffer, offset) {
  let received = 0;
  while (received < buffer.length) {
    const { bytesRead } = await handle.read(buffer, received, buffer.length - received, offset + received);
    if (!bytesRead) throw new Error('文件在扫描期间发生变化。');
    received += bytesRead;
  }
}

function unchanged(file, stat, mtime) {
  return stat.isFile() && stat.size === file.size &&
    (mtime === undefined ? Math.trunc(stat.mtimeMs) === file.modified : stat.mtimeMs === mtime);
}

async function readHash(file, sampleOnly) {
  // lstat protects against most changed links; fstat binds the rest of the read to the opened file.
  if (!unchanged(file, await fs.promises.lstat(file.path))) return null;
  const handle = await open(file.path, 'r');
  try {
    const stat = await handle.stat();
    if (!unchanged(file, stat)) return null;
    const hash = createHash('sha256');
    if (sampleOnly) {
      const buffer = Buffer.allocUnsafe(sampleLength);
      const positions = [0, Math.floor((file.size - sampleLength) / 2), file.size - sampleLength];
      for (const offset of positions) {
        await readExact(handle, buffer, offset);
        hash.update(buffer);
      }
    } else if (file.size <= sampleLength * 3) {
      const buffer = Buffer.allocUnsafe(file.size);
      await readExact(handle, buffer, 0);
      hash.update(buffer);
    } else {
      // A bounded stream covers the full content without loading even very large files into memory.
      const stream = handle.createReadStream({ autoClose: false, end: file.size - 1, highWaterMark: 512 * 1024 });
      let read = 0;
      for await (const chunk of stream) {
        read += chunk.length;
        hash.update(chunk);
      }
      if (read !== file.size) return null;
    }
    if (!unchanged(file, await handle.stat(), stat.mtimeMs)) return null;
    let identity = null;
    if (stat.nlink > 1) {
      const fileId = await handle.stat({ bigint: true });
      if (fileId.ino !== 0n) identity = String(fileId.dev) + ':' + String(fileId.ino);
    }
    return { hash: hash.digest('hex'), identity };
  } finally {
    await handle.close();
  }
}

async function hashBuckets(buckets, phase, start, end, run) {
  const total = [...buckets.values()].reduce((sum, files) => sum + files.length, 0);
  let processed = 0;
  report(phase, true, start, '…');
  const iterator = function* () {
    for (const [key, files] of buckets) {
      for (const file of files) yield { key, file };
    }
  }();
  const workers = Array.from({ length: 8 }, async () => {
    for (const { key, file } of iterator) {
      try {
        const calculated = await readHash(file, phase === 'sampling' && file.size > sampleLength * 3);
        if (calculated) run(key, file, calculated);
        else stats.skipped++;
      } catch {
        stats.skipped++;
      }
      processed++;
      report(phase, false, start + (end - start) * processed / Math.max(total, 1),
        '（' + processed.toLocaleString('zh-CN') + ' / ' + total.toLocaleString('zh-CN') + '）');
    }
  });
  await Promise.all(workers);
}

async function findDuplicates(sizes) {
  removeSingletons(sizes);
  const samples = new Map();
  await hashBuckets(sizes, 'sampling', 40, 72, (size, file, { hash, identity }) => {
    addToBucket(samples, size + ':' + hash, { ...file, identity, hash });
  });
  sizes.clear();
  removeSingletons(samples);

  const complete = new Map();
  for (const [key, files] of samples) {
    const seen = new Set();
    const distinct = files.sort((a, b) => a.path.localeCompare(b.path)).filter(file => {
      if (file.identity === null) return true;
      if (seen.has(file.identity)) return false;
      seen.add(file.identity);
      return true;
    });
    if (distinct.length < 2) {
      samples.delete(key);
    } else if (distinct[0].size <= sampleLength * 3) {
      complete.set(key, distinct);
      samples.delete(key);
    } else {
      samples.set(key, distinct);
    }
  }

  await hashBuckets(samples, 'hashing', 72, 99, (_key, file, { hash, identity }) => {
    addToBucket(complete, file.size + ':' + hash, { ...file, identity, hash });
  });
  samples.clear();
  removeSingletons(complete);

  return [...complete.values()].map(files => toDuplicateGroup(files[0].hash, files));
}

function toDuplicateGroup(hash, files) {
  files.sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path));
  return {
    hash,
    sizeBytes: files[0].size,
    files: files.map(({ name, path, size, modified }, i) => ({ name, path, size, modified, keep: i === 0 })),
  };
}

const fileCategories = new Map(Object.entries({
  视频: 'mp4 mkv avi mov wmv m4v flv ts rmvb',
  图片: 'jpg jpeg png gif bmp webp svg heic tiff',
  文档: 'pdf doc docx xls xlsx ppt pptx txt md',
  压缩包: 'zip rar 7z tar gz bz2 xz',
  音频: 'mp3 wav flac aac ogg m4a wma',
  镜像: 'iso img',
  虚拟盘: 'vhd vhdx vmdk qcow2',
}).flatMap(([category, extensions]) => extensions.split(' ').map(extension => ['.' + extension, category])));

async function scan() {
  const started = performance.now();
  const files = [];
  const sizes = new Map();
  let groups = [];
  const onFile = duplicates ? file => addToBucket(sizes, file.size, file) : file => files.push(file);
  report('scanning', true);
  try {
    await useNativeInventory(onFile, group => groups.push(group));
  } catch {
    files.length = 0;
    sizes.clear();
    groups.length = 0;
    Object.assign(stats, { scannedFiles: 0, skipped: 0, failedRoots: [] });
    report('scanning', true);
    useNodeInventory(onFile, duplicates ? await getDuplicateFilter() : null);
    if (duplicates) groups = await findDuplicates(sizes);
  }
  if (stats.failedRoots.length === roots.length) {
    throw new Error(selectedDirectory ? '无法读取选定的文件夹，请重新选择。' : '无法读取所选磁盘，请检查磁盘是否仍可访问。');
  }

  let results;
  if (duplicates) {
    groups.sort((a, b) => b.sizeBytes * (b.files.length - 1) - a.sizeBytes * (a.files.length - 1) ||
      a.files[0].path.localeCompare(b.files[0].path));
    results = { groups, durationMs: Math.round(performance.now() - started) };
  } else {
    files.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
    results = { files: files.map(({ name, path: filePath, size, modified }) => {
      const extension = path.extname(name).toLowerCase();
      return { name, path: filePath, ext: fileCategories.get(extension) || extension || '其他', sizeBytes: size, modified };
    }) };
  }
  report('done', true, 100);
  return { ...results, ...stats, roots };
}

scan()
  .then(result => parentPort.postMessage({ result }))
  .catch(error => parentPort.postMessage({ error: error.message }));

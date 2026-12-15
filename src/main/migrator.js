'use strict';

const fs = require('fs/promises');
const { constants } = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { discoverMigrationSources } = require('./migration-sources');

let activeMigration;
let discovery;
let detectedSources = new Map();

function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + ' GB';
  if (bytes >= 1024 ** 2) return Math.round(bytes / 1024 ** 2) + ' MB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
  return bytes + ' B';
}

function samePath(left, right) {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function overlaps(left, right) {
  const first = path.resolve(left).toLowerCase() + path.sep;
  const second = path.resolve(right).toLowerCase() + path.sep;
  return first.startsWith(second) || second.startsWith(first);
}

async function walkData(root, onFile, onDirectory) {
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (onDirectory) await onDirectory(fullPath);
        pending.push(fullPath);
      } else if (entry.isFile()) {
        await onFile(fullPath);
      } else {
        throw new Error(`数据目录含有链接或特殊文件，请先检查 ${fullPath}`);
      }
    }
  }
}

async function measureSource(source) {
  let sizeBytes = 0;
  try {
    await walkData(source.sourcePath, async file => {
      const stats = await fs.lstat(file);
      if (!stats.isFile()) throw new Error('目录内容已变更');
      sizeBytes += stats.size;
    });
  } catch {
    return null;
  }
  return { ...source, exists: true, sizeBytes, sizeStr: formatSize(sizeBytes) };
}

async function listMigratableApps() {
  if (!discovery) {
    discovery = (async () => {
      const sources = await discoverMigrationSources();
      const measured = await Promise.all(sources.map(measureSource));
      const ranked = measured.filter(source => source?.sizeBytes > 0)
        .sort((a, b) => b.sizeBytes - a.sizeBytes || a.key.localeCompare(b.key));
      const candidates = [];
      for (const source of ranked) {
        if (candidates.some(other => overlaps(source.sourcePath, other.sourcePath))) continue;
        candidates.push(source);
        if (candidates.length === 5) break;
      }
      detectedSources = new Map(candidates.map(candidate => [candidate.key, candidate]));
      return candidates;
    })().finally(() => { discovery = null; });
  }
  return discovery;
}

async function requireMissing(file, message) {
  try {
    await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error(message);
}

async function validatePaths(key, sourcePath, targetDirectory, targetPath) {
  const detected = detectedSources.get(key);
  if (!detected || typeof sourcePath !== 'string' || !samePath(sourcePath, detected.sourcePath)) {
    throw new Error('源目录已失效，请重新识别可迁移数据。');
  }
  const sourceStats = await fs.lstat(detected.sourcePath);
  const source = await fs.realpath(detected.sourcePath);
  if (!sourceStats.isDirectory() || !samePath(source, detected.sourcePath)) {
    throw new Error('源目录位置已变更，请重新识别可迁移数据。');
  }
  const onDrive = location => typeof location === 'string' && /^[a-z]:[\\/]/i.test(location);
  if (!onDrive(targetDirectory ?? targetPath)) {
    throw new Error('请选择其他磁盘上的目标目录。');
  }
  const requested = targetDirectory ? path.join(targetDirectory, detected.targetName) : path.resolve(targetPath);
  const parent = await fs.realpath(path.dirname(requested));
  const parentStats = await fs.stat(parent);
  if (!parentStats.isDirectory() || parentStats.dev === sourceStats.dev || !/^[a-z]:[\\/]/i.test(parent)) {
    throw new Error('请选择其他磁盘上的目标目录。');
  }
  const target = path.join(parent, path.basename(requested));
  await requireMissing(target, '目标数据目录已存在，请选择其他位置。');
  return { source, target, parent };
}

async function getMigrationTarget({ key, sourcePath, targetDirectory }) {
  const { target } = await validatePaths(key, sourcePath, targetDirectory);
  return target;
}

async function inventoryFiles(source, checkCancelled) {
  const files = new Map();
  let bytes = 0;
  await walkData(source, async file => {
    checkCancelled();
    const stats = await fs.lstat(file);
    if (!stats.isFile()) throw new Error(`文件类型已变更，请重试 ${file}`);
    files.set(path.relative(source, file), { size: stats.size, modified: stats.mtimeMs });
    bytes += stats.size;
  }, checkCancelled);
  return { files, bytes };
}

async function copyData(source, target, files, emit, checkCancelled) {
  let copied = 0;
  await walkData(source, async file => {
    checkCancelled();
    const relative = path.relative(source, file);
    const expected = files.get(relative);
    if (!expected) throw new Error(`复制期间有新文件写入，请退出对应软件后重试 ${file}`);
    const destination = path.join(target, relative);
    await fs.copyFile(file, destination, constants.COPYFILE_EXCL);
    if ((await fs.stat(destination)).size !== expected.size) {
      throw new Error(`目标文件大小校验失败 ${destination}`);
    }
    copied++;
    if (copied % 100 === 0 || copied === files.size) {
      emit(10 + Math.floor(copied / Math.max(files.size, 1) * 69), `正在复制文件… (${copied}/${files.size})`);
    }
  }, async directory => {
    checkCancelled();
    await fs.mkdir(path.join(target, path.relative(source, directory)));
  });
  if (copied !== files.size) throw new Error('复制期间有文件变更，请退出对应软件后重试。');
}

async function startMigration({ key, sourcePath, targetDirectory, targetPath, doBackup = true, doJunction = true }, onProgress) {
  if (activeMigration) throw new Error('已有迁移任务正在运行。');
  const job = { cancelled: false };
  activeMigration = job;
  const cancelled = new Error('迁移已取消');
  const checkCancelled = () => { if (job.cancelled) throw cancelled; };
  const emit = (pct, message, extra = {}) => onProgress({ key, pct, message, ...extra });
  let target;
  let createdTarget = false;
  let preserveTarget = false;

  try {
    emit(5, '正在检查数据目录和目标磁盘…');
    const paths = await validatePaths(key, sourcePath, targetDirectory, targetPath);
    const { source, parent } = paths;
    target = paths.target;
    const sourceData = await inventoryFiles(source, checkCancelled);
    const { files, bytes } = sourceData;
    if (files.size === 0) throw new Error('源目录没有可迁移的文件。');
    const disk = await fs.statfs(parent);
    if (disk.bavail * disk.bsize < Math.ceil(bytes * 1.1)) {
      throw new Error(`目标磁盘空间不足，需要 ${formatSize(Math.ceil(bytes * 1.1))}。`);
    }

    checkCancelled();
    await fs.mkdir(target);
    createdTarget = true;
    emit(10, '正在复制文件…');
    await copyData(source, target, files, emit, checkCancelled);
    emit(85, '正在核对文件完整性…');
    const verified = await inventoryFiles(source, checkCancelled);
    const changed = new Error('复制期间源文件有变更，请退出对应软件后重试。');
    if (verified.files.size !== files.size) throw changed;
    for (const [name, original] of files) {
      const copied = verified.files.get(name);
      if (copied?.size !== original.size || copied.modified !== original.modified) throw changed;
    }
    checkCancelled();

    const backup = doBackup ? `${source}.bak` : `${source}.迁移暂存-${randomUUID()}`;
    await requireMissing(backup, '原目录旁已有备份，请先处理该备份。');
    const currentSource = await fs.lstat(source);
    if (!currentSource.isDirectory() || !samePath(await fs.realpath(source), source)) {
      throw new Error('源目录位置已变更，请重新识别可迁移数据。');
    }
    checkCancelled();
    emit(90, doJunction ? '正在切换目录联接…' : '正在切换数据目录…');
    await fs.rename(source, backup);
    if (doJunction) {
      try {
        await fs.symlink(target, source, 'junction');
      } catch (error) {
        try { await fs.rename(backup, source); }
        catch {
          preserveTarget = true;
          throw new Error(`创建目录联接失败，原始数据已保留在 ${backup}。`);
        }
        throw new Error(`创建目录联接失败，已恢复原目录。${error.message}`);
      }
    }

    preserveTarget = true;
    detectedSources.delete(key);
    let backupPath = backup;
    if (!doBackup) {
      try {
        await fs.rm(backup, { recursive: true, force: true });
        backupPath = '';
      } catch {}
    }
    const freedBytes = backupPath ? 0 : bytes;
    const result = { freedBytes, freedStr: formatSize(freedBytes), backupPath };
    emit(100, '迁移完成', { done: true, ...result });
    return result;
  } catch (error) {
    if (createdTarget && !preserveTarget) {
      try { await fs.rm(target, { recursive: true, force: true }); }
      catch { throw new Error(`${error.message}。目标目录中有残留文件 ${target}`); }
    }
    if (error !== cancelled) throw error;
    emit(0, cancelled.message, { cancelled: true });
    return { cancelled: true };
  } finally {
    activeMigration = null;
  }
}

function cancelMigration() {
  if (activeMigration) activeMigration.cancelled = true;
}

module.exports = { listMigratableApps, getMigrationTarget, startMigration, cancelMigration };

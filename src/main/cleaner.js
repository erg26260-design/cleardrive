'use strict';

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { exec } = require('child_process');
const util = require('util');

const execAsync = util.promisify(exec);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatSize(bytes) {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + ' GB';
  if (bytes >= 1048576)    return Math.round(bytes / 1048576) + ' MB';
  return Math.round(bytes / 1024) + ' KB';
}

function pathKey(location) {
  const normalized = path.resolve(location);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function containsPath(directory, candidate) {
  return candidate === directory || candidate.startsWith(directory.endsWith(path.sep) ? directory : directory + path.sep);
}

async function protectedLocations(whitelist) {
  const entries = (Array.isArray(whitelist) ? whitelist : [])
    .map(entry => typeof entry === 'string' ? entry : entry?.path)
    .filter(entry => typeof entry === 'string' && path.isAbsolute(entry));
  const resolved = await Promise.all(entries.map(entry => fs.promises.realpath(entry).catch(() => entry)));
  const locations = [...new Set([...entries, ...resolved].map(pathKey))];
  return {
    includes: candidate => locations.some(location => containsPath(location, pathKey(candidate))),
    intersects: candidate => {
      const key = pathKey(candidate);
      return locations.some(location => containsPath(location, key) || containsPath(key, location));
    },
  };
}

/** Recursive directory size; silently skips inaccessible paths. */
async function dirSize(dirPath, isProtected = () => false) {
  let total = 0;
  async function walk(p) {
    if (isProtected(p)) return;
    let entries;
    try { entries = await fs.promises.readdir(p, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      const full = path.join(p, entry.name);
      if (isProtected(full)) continue;
      try {
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const stat = await fs.promises.stat(full);
          total += stat.size;
        }
      } catch { /* skip locked / inaccessible */ }
    }
  }
  await walk(dirPath);
  return total;
}

async function readCleanupEntries(dirPath, report) {
  report(dirPath);
  try { return await fs.promises.readdir(dirPath, { withFileTypes: true }); }
  catch (error) {
    if (error.code !== 'ENOENT') report(dirPath, 'failed');
    return [];
  }
}

/** Delete files and subdirectories inside dirPath, keeping the root.
 *  Files are deleted in parallel batches of FILE_BATCH; directories are
 *  still processed depth-first so progress stays meaningful.
 */
const FILE_BATCH = 16;

async function deleteContents(dirPath, isProtected = () => false, report = () => {}) {
  let count = 0, freed = 0;
  if (isProtected(dirPath)) {
    report(dirPath, 'skipped');
    return { count, freed };
  }
  const entries = await readCleanupEntries(dirPath, report);

  const fileEntries = entries.filter(e => e.isFile() || e.isSymbolicLink());
  const dirEntries  = entries.filter(e => e.isDirectory());

  // ── delete files in parallel batches ───────────────────────────────────
  for (let i = 0; i < fileEntries.length; i += FILE_BATCH) {
    await Promise.all(fileEntries.slice(i, i + FILE_BATCH).map(async entry => {
      const full = path.join(dirPath, entry.name);
      if (isProtected(full)) { report(full, 'skipped'); return; }
      report(full);
      try {
        const stat = await fs.promises.lstat(full);
        if (!stat.isFile() && !stat.isSymbolicLink()) return;
        await fs.promises.unlink(full);
        count++;
        freed += stat.isFile() ? stat.size : 0;
        report(full, 'removed', stat.isFile() ? stat.size : 0);
      } catch (error) {
        if (error.code !== 'ENOENT') report(full, 'failed');
      }
    }));
  }

  // ── recurse into subdirectories ─────────────────────────────────────────
  for (const entry of dirEntries) {
    const full = path.join(dirPath, entry.name);
    if (isProtected(full)) { report(full, 'skipped'); continue; }
    const sub = await deleteContents(full, isProtected, report);
    count += sub.count;
    freed += sub.freed;
    try { await fs.promises.rmdir(full); }
    catch (error) {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') report(full, 'failed');
    }
  }

  return { count, freed };
}

// ---------------------------------------------------------------------------
// Private scan helpers
// ---------------------------------------------------------------------------

/** Size of only *.db files in a flat directory (thumbcache). */
async function dirSizeFiltered(dirPath, ext, isProtected) {
  let total = 0;
  let entries;
  try { entries = await fs.promises.readdir(dirPath, { withFileTypes: true }); }
  catch { return 0; }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (path.extname(entry.name).toLowerCase() !== ext) continue;
    try {
      const file = path.join(dirPath, entry.name);
      if (isProtected(file)) continue;
      const stat = await fs.promises.stat(file);
      total += stat.size;
    } catch {}
  }
  return total;
}

/** Size of old installer files in Downloads folder (non-recursive). */
async function calcOldInstallerSize(downloadsPath, isProtected) {
  const INSTALLER_EXTS = new Set(['.exe', '.msi', '.pkg', '.dmg']);
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  let total = 0;
  let entries;
  try { entries = await fs.promises.readdir(downloadsPath, { withFileTypes: true }); }
  catch { return 0; }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!INSTALLER_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
    try {
      const file = path.join(downloadsPath, entry.name);
      if (isProtected(file)) continue;
      const stat = await fs.promises.stat(file);
      if (stat.mtimeMs < cutoff) total += stat.size;
    } catch {}
  }
  return total;
}

/** Recycle-bin size via PowerShell (needs no admin). */
async function getRecycleBinSize() {
  try {
    const enc = Buffer.from(
      `(Get-ChildItem -Path 'C:\\$Recycle.Bin' -Force -Recurse -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum`,
      'utf16le'
    ).toString('base64');
    const { stdout } = await execAsync(
      `powershell.exe -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${enc}`,
      { timeout: 15000, windowsHide: true }
    );
    return parseInt(stdout.trim()) || 0;
  } catch { return 0; }
}

// ---------------------------------------------------------------------------
// Private clean helpers
// ---------------------------------------------------------------------------

/** Delete files matching extension in a flat directory. */
async function deleteFilteredFiles(dirPath, acceptsExtension, isProtected, report, cutoff = Infinity) {
  const entries = await readCleanupEntries(dirPath, report);
  for (const entry of entries) {
    if (!entry.isFile() || !acceptsExtension(path.extname(entry.name).toLowerCase())) continue;
    const full = path.join(dirPath, entry.name);
    if (isProtected(full)) {
      report(full, 'skipped');
      continue;
    }
    report(full);
    try {
      const stat = await fs.promises.lstat(full);
      if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
      await fs.promises.unlink(full);
      report(full, 'removed', stat.size);
    } catch (error) {
      if (error.code !== 'ENOENT') report(full, 'failed');
    }
  }
}

// ---------------------------------------------------------------------------
// scanJunk
// ---------------------------------------------------------------------------

function cleanDefinitions() {
  const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const TEMP  = process.env.TEMP || path.join(LOCAL, 'Temp');
  const HOME  = os.homedir();

  return [
    {
      id: 'temp-user', icon: '🗃', name: '用户临时文件',
      desc: '应用程序运行时产生的临时文件，安全删除',
      dirPath: TEMP, safe: true,
    },
    {
      id: 'temp-sys', icon: '🗃', name: '系统临时文件',
      desc: 'Windows 系统临时目录，可安全清理',
      dirPath: 'C:\\Windows\\Temp', safe: true,
    },
    {
      id: 'win-update', icon: '📦', name: 'Windows更新缓存',
      desc: '已安装的系统更新安装包，安装完成后可删除',
      dirPath: 'C:\\Windows\\SoftwareDistribution\\Download', safe: true,
    },
    {
      id: 'browser-edge', icon: '🌐', name: 'Edge浏览器缓存',
      desc: 'Microsoft Edge 缓存的网页图片与脚本文件',
      dirPath: path.join(LOCAL, 'Microsoft', 'Edge', 'User Data', 'Default', 'Cache'),
      safe: true,
    },
    {
      id: 'browser-chrome', icon: '🌐', name: 'Chrome浏览器缓存',
      desc: 'Google Chrome 缓存的网页图片与脚本文件',
      dirPath: path.join(LOCAL, 'Google', 'Chrome', 'User Data', 'Default', 'Cache'),
      safe: true,
    },
    {
      id: 'wer', icon: '📋', name: 'Windows错误报告',
      desc: '应用崩溃时产生的错误报告文件，可安全删除',
      dirPath: path.join(LOCAL, 'Microsoft', 'Windows', 'WER'),
      safe: true,
    },
    {
      id: 'crash', icon: '📋', name: '崩溃转储文件',
      desc: '应用程序崩溃时留下的内存转储文件',
      dirPath: path.join(LOCAL, 'CrashDumps'),
      safe: true,
    },
    {
      id: 'thumbcache', icon: '🗃', name: '缩略图缓存',
      desc: 'Windows 资源管理器缩略图缓存（*.db 文件）',
      dirPath: path.join(LOCAL, 'Microsoft', 'Windows', 'Explorer'),
      safe: true, filterExt: '.db',
    },
    {
      id: 'recycle', icon: '🗑', name: '回收站',
      desc: '回收站中等待永久删除的文件（操作不可撤销）',
      dirPath: 'C:\\$Recycle.Bin',
      safe: false, special: 'recycle',
    },
    {
      id: 'downloads-old', icon: '📥', name: '90天前的安装包',
      desc: '下载目录中超过 90 天未使用的安装程序文件',
      dirPath: path.join(HOME, 'Downloads'),
      safe: true, special: 'old-installers',
    },
  ];
}

async function scanJunk({ whitelist } = {}) {
  const protectedPaths = await protectedLocations(whitelist);

  // All categories are scanned in parallel for maximum speed.
  const items = await Promise.all(cleanDefinitions().map(async def => {
    let exists = false;
    let sizeBytes = 0;

    try {
      const stat = await fs.promises.lstat(def.dirPath);
      exists = stat.isDirectory();
    } catch { /* path doesn't exist */ }

    if (exists && !protectedPaths.includes(def.dirPath)) {
      try {
        const physicalPath = await fs.promises.realpath(def.dirPath);
        if (!protectedPaths.includes(physicalPath)) {
          if (def.special === 'recycle') {
            if (!protectedPaths.intersects(physicalPath)) sizeBytes = await getRecycleBinSize();
          } else if (def.special === 'old-installers') {
            sizeBytes = await calcOldInstallerSize(physicalPath, protectedPaths.includes);
          } else if (def.filterExt) {
            sizeBytes = await dirSizeFiltered(physicalPath, def.filterExt, protectedPaths.includes);
          } else {
            sizeBytes = await dirSize(physicalPath, protectedPaths.includes);
          }
        }
      } catch { sizeBytes = 0; }
    }

    return {
      id:       def.id,
      icon:     def.icon,
      name:     def.name,
      desc:     def.desc,
      sizeStr:  formatSize(sizeBytes),
      sizeBytes,
      size:     sizeBytes,   // alias for renderer compatibility
      safe:     def.safe,
      path:     def.dirPath,
      exists,
    };
  }));

  return { items };
}

// ---------------------------------------------------------------------------
// executeClean
// ---------------------------------------------------------------------------

async function executeClean({ ids, whitelist, onProgress = () => {} }) {
  const definitions = new Map(cleanDefinitions().map(definition => [definition.id, definition]));
  const selected = [...new Set(Array.isArray(ids) ? ids : [])].map(id => definitions.get(id)).filter(Boolean);
  const progress = {
    totalCategories: selected.length,
    completedCategories: 0,
    categoryId: null,
    categoryResult: null,
    currentPath: '',
    fileCount: 0,
    freedBytes: 0,
    skippedCount: 0,
    failedCount: 0,
    recycleBinCleared: false,
  };
  let lastUpdate = 0;
  const emit = force => {
    const now = Date.now();
    if (!force && now - lastUpdate < 120) return;
    lastUpdate = now;
    onProgress({ ...progress });
  };
  const report = (currentPath, action, bytes = 0) => {
    progress.currentPath = currentPath;
    if (action === 'removed') {
      progress.fileCount++;
      progress.freedBytes += bytes;
    }
    if (action === 'skipped') progress.skippedCount++;
    if (action === 'failed') progress.failedCount++;
    emit(false);
  };
  const protectedPaths = await protectedLocations(whitelist);

  for (const def of selected) {
    const previousSkipped = progress.skippedCount;
    const previousFailed = progress.failedCount;
    progress.categoryId = def.id;
    progress.categoryResult = null;
    progress.currentPath = def.dirPath;
    emit(true);
    try {
      if (protectedPaths.includes(def.dirPath) || !(await fs.promises.lstat(def.dirPath)).isDirectory()) {
        report(def.dirPath, 'skipped');
        continue;
      }
      const physicalPath = await fs.promises.realpath(def.dirPath);
      if (protectedPaths.includes(physicalPath)) {
        report(physicalPath, 'skipped');
        continue;
      }
      if (def.special === 'recycle') {
        if (protectedPaths.intersects(physicalPath)) {
          report(physicalPath, 'skipped');
        } else {
          await execAsync('cmd /c "rd /s /q C:\\$Recycle.Bin"', { timeout: 30000, windowsHide: true });
          progress.recycleBinCleared = true;
        }
      } else if (def.special === 'old-installers') {
        const installerExtensions = new Set(['.exe', '.msi', '.pkg', '.dmg']);
        const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
        await deleteFilteredFiles(physicalPath, ext => installerExtensions.has(ext), protectedPaths.includes, report, cutoff);
      } else if (def.filterExt) {
        await deleteFilteredFiles(physicalPath, ext => ext === def.filterExt, protectedPaths.includes, report);
      } else {
        await deleteContents(physicalPath, protectedPaths.includes, report);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') report(def.dirPath, 'failed');
    } finally {
      progress.completedCategories++;
      progress.categoryResult = progress.failedCount > previousFailed ? 'failed'
        : progress.skippedCount > previousSkipped ? 'skipped' : 'completed';
      progress.currentPath = '';
      emit(true);
    }
  }

  return {
    freedStr: formatSize(progress.freedBytes),
    freedBytes: progress.freedBytes,
    fileCount: progress.fileCount,
    skippedCount: progress.skippedCount,
    failedCount: progress.failedCount,
    recycleBinCleared: progress.recycleBinCleared,
  };
}

module.exports = { scanJunk, executeClean, dirSize, deleteContents, formatSize };

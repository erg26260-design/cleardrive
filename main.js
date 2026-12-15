'use strict'
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, nativeImage, nativeTheme, dialog, clipboard } = require('electron')
const path  = require('path')
const { exec } = require('child_process')
const fs    = require('fs')
const os    = require('os')

const sysinfo  = require('./src/main/sysinfo')
const cleaner  = require('./src/main/cleaner')
const migrator = require('./src/main/migrator')
const registry = require('./src/main/registry')
const appUninstaller = require('./src/main/app-uninstall')
const scanner  = require('./src/main/scanner')
const diskAnalyzer = require('./src/main/disk-analyzer')
const { fileSearch } = require('./src/main/search')
const Settings = require('./src/main/settings')
const { windowsRoot } = require('./src/main/windows')

let settings = null

let mainWindow, tray, diskMonitorInterval

/* ── helpers ─────────────────────────────────────────────────────────── */
function run(cmd, opts = {}) {
  return new Promise((resolve, reject) => {
    exec(cmd, { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024, ...opts },
      (err, stdout) => { if (err) reject(err); else resolve(stdout) })
  })
}

function fmtBytes(b) {
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB'
  if (b >= 1048576)    return (b / 1048576).toFixed(1)    + ' MB'
  if (b >= 1024)       return (b / 1024).toFixed(1)       + ' KB'
  return (b || 0) + ' B'
}

async function getDirSize(dir) {
  try {
    const esc = dir.replace(/'/g, "''")
    const out = await run(
      `powershell -NoProfile -Command "(Get-ChildItem -Path '${esc}' -Recurse -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum"`
    )
    return parseInt(out.trim()) || 0
  } catch { return 0 }
}

/* ── window ───────────────────────────────────────────────────────────── */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280, height: 800,
    minWidth: 960, minHeight: 640,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    },
    icon: path.join(__dirname, '原型设计', 'logo.ico'),
    show: false,
    backgroundColor: '#f3f3f5'
  })
  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'))
  mainWindow.once('ready-to-show', () => {
    mainWindow.show()
    mainWindow.webContents.send('theme:change', { dark: nativeTheme.shouldUseDarkColors })
  })
  mainWindow.on('close', e => { e.preventDefault(); mainWindow.hide() })
}

/* ── tray ────────────────────────────────────────────────────────────── */
function createTray() {
  try {
    const ico = nativeImage.createFromPath(path.join(__dirname, '原型设计', 'logo.ico'))
    tray = new Tray(ico.isEmpty() ? nativeImage.createEmpty() : ico.resize({ width: 16, height: 16 }))
    tray.setToolTip('ClearDrive 净盘')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开主界面', click: () => { mainWindow.show(); mainWindow.focus() } },
      { type: 'separator' },
      { label: '退出', click: exitApp }
    ]))
    tray.on('click', () => mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show())
  } catch (e) {}
}

/* ── low-disk monitor ────────────────────────────────────────────────── */
async function getDisksRaw() {
  const drives = await registry.getDrives()
  return drives.map(({ letter, free, size }) => ({ id: letter, free, size, used: size - free }))
}

function startDiskMonitor() {
  diskMonitorInterval = setInterval(async () => {
    try {
      const disks = await getDisksRaw()
      const c = disks.find(d => d.id === 'C:')
      if (c && mainWindow) {
        const freeGB = Math.round(c.free / 1073741824)
        if (freeGB < 20) mainWindow.webContents.send('disk:lowAlert', { freeGB })
      }
    } catch (e) {}
  }, 5 * 60 * 1000)
}

app.whenReady().then(() => {
  settings = new Settings(app.getPath('userData'))
  createWindow()
  // Asking for status starts the native indexer without waiting for its first scan.
  void fileSearch.status()
  createTray()
  startDiskMonitor()
  nativeTheme.on('updated', () => {
    if (mainWindow) mainWindow.webContents.send('theme:change', { dark: nativeTheme.shouldUseDarkColors })
  })
})

app.on('window-all-closed', () => { /* stay alive in tray */ })
app.on('before-quit', () => {
  if (diskMonitorInterval) clearInterval(diskMonitorInterval)
  diskAnalyzer.dispose()
  fileSearch.close()
})

function exitApp() {
  tray?.destroy()
  diskAnalyzer.dispose()
  fileSearch.close()
  app.exit()
}

/* ── window controls ─────────────────────────────────────────────────── */
// Legacy kebab names kept for safety; renderer uses win:* names via preload
ipcMain.handle('window-minimize', () => mainWindow.minimize())
ipcMain.handle('window-maximize', () => mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize())
ipcMain.handle('window-close',    () => mainWindow.hide())
ipcMain.handle('window-quit',     exitApp)
ipcMain.handle('win:minimize',    () => mainWindow.minimize())
ipcMain.handle('win:maximize',    () => mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize())
ipcMain.handle('win:close',       () => mainWindow.hide())
ipcMain.handle('app:getVersion',  () => app.getVersion())

/* ── disk info ────────────────────────────────────────────────────────── */
ipcMain.handle('get-disk-info', async () => {
  try { return { success: true, disks: await getDisksRaw() } }
  catch (e) { return { success: false, error: e.message } }
})

/* ── memory / cpu (优化页) ───────────────────────────────────────────── */
ipcMain.handle('get-memory-info', () => ({
  total: os.totalmem(),
  free:  os.freemem(),
  used:  os.totalmem() - os.freemem()
}))

ipcMain.handle('get-cpu-info', async () => {
  try {
    const out = await run('wmic cpu get LoadPercentage /format:value')
    const m = out.match(/LoadPercentage=(\d+)/)
    const cpus = os.cpus()
    return { load: m ? parseInt(m[1]) : 0, cores: cpus.length, model: cpus[0] ? cpus[0].model : 'Unknown' }
  } catch {
    const cpus = os.cpus()
    return { load: 0, cores: cpus.length, model: cpus[0] ? cpus[0].model : 'Unknown' }
  }
})

/* ── processes (内存优化) ────────────────────────────────────────────── */
ipcMain.handle('get-processes', async () => {
  try {
    const out = await run('tasklist /fo csv /nh')
    const list = []
    for (const row of out.trim().split('\n').filter(l => l.trim())) {
      const p = row.trim().split('","').map(x => x.replace(/^"|"$/g, ''))
      if (p.length >= 5) {
        const name  = p[0]
        const pid   = parseInt(p[1]) || 0
        const memKB = parseInt(p[4].replace(/[^\d]/g, '')) || 0
        list.push({ name, pid, memKB, memMB: (memKB / 1024).toFixed(1) })
      }
    }
    list.sort((a, b) => b.memKB - a.memKB)
    return { success: true, processes: list.slice(0, 60) }
  } catch (e) { return { success: false, error: e.message } }
})

ipcMain.handle('kill-process', async (_e, pid) => {
  try { await run(`taskkill /PID ${pid} /F`); return { success: true } }
  catch (e) { return { success: false, error: e.message } }
})

/* ── startup items (开机启动优化) ────────────────────────────────────── */
const RUN_KEYS = [
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run',
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run',
]

async function queryRunKey(key, enabled) {
  const items = []
  try {
    const out = await run(`reg query "${key}"`)
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(.+?)\s+REG_SZ\s+(.+)$/)
      if (m) items.push({ name: m[1].trim(), path: m[2].trim(), key, enabled })
    }
  } catch {}
  return items
}

ipcMain.handle('get-startup-items', async () => {
  const items = []
  for (const k of RUN_KEYS) items.push(...await queryRunKey(k, true))
  const disabledKey = 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run-Disabled'
  items.push(...await queryRunKey(disabledKey, false))
  return { success: true, items }
})

ipcMain.handle('disable-startup-item', async (_e, { name, key }) => {
  try {
    const out = await run(`reg query "${key}" /v "${name}"`)
    const m = out.match(/REG_SZ\s+(.+)/)
    const val = m ? m[1].trim() : ''
    await run(`reg delete "${key}" /v "${name}" /f`)
    const dis = key.replace(/\\Run$/, '\\Run-Disabled')
    await run(`reg add "${dis}" /v "${name}" /t REG_SZ /d "${val}" /f`)
    return { success: true }
  } catch (e) { return { success: false, error: e.message } }
})

ipcMain.handle('enable-startup-item', async (_e, { name, key }) => {
  try {
    const dis = key.replace(/\\Run$/, '\\Run-Disabled')
    const out = await run(`reg query "${dis}" /v "${name}"`)
    const m = out.match(/REG_SZ\s+(.+)/)
    const val = m ? m[1].trim() : ''
    await run(`reg delete "${dis}" /v "${name}" /f`)
    const en = dis.replace('Run-Disabled', 'Run')
    await run(`reg add "${en}" /v "${name}" /t REG_SZ /d "${val}" /f`)
    return { success: true }
  } catch (e) { return { success: false, error: e.message } }
})

/* ── junk locations ──────────────────────────────────────────────────── */
function getJunkLocs() {
  const h = os.homedir()
  return [
    { id:'usertemp',     name:'用户临时文件',    desc:'%TEMP% 目录',                 path: process.env.TEMP || path.join(h,'AppData','Local','Temp'),                                       safe:true },
    { id:'wintemp',      name:'Windows 临时文件', desc:'C:\\Windows\\Temp',            path:'C:\\Windows\\Temp',                                                                             safe:true },
    { id:'updatecache',  name:'更新下载缓存',     desc:'已下载的更新包（可重新获取）', path:'C:\\Windows\\SoftwareDistribution\\Download',                                                   safe:true },
    { id:'prefetch',     name:'预加载文件',       desc:'Windows Prefetch',             path:'C:\\Windows\\Prefetch',                                                                         safe:true },
    { id:'inetcache',    name:'IE/Edge旧缓存',    desc:'INetCache 目录',               path: path.join(h,'AppData','Local','Microsoft','Windows','INetCache'),                               safe:true },
    { id:'edgecache',    name:'Edge 缓存',        desc:'Edge 缓存文件',                path: path.join(h,'AppData','Local','Microsoft','Edge','User Data','Default','Cache'),                safe:true },
    { id:'chromecache',  name:'Chrome 缓存',      desc:'Chrome 缓存文件',              path: path.join(h,'AppData','Local','Google','Chrome','User Data','Default','Cache'),                 safe:true },
    { id:'thumbs',       name:'缩略图缓存',       desc:'Explorer 缩略图数据库',        path: path.join(h,'AppData','Local','Microsoft','Windows','Explorer'),                                safe:true },
    { id:'errorreports', name:'错误报告',         desc:'Windows 错误报告队列',         path:'C:\\ProgramData\\Microsoft\\Windows\\WER\\ReportQueue',                                         safe:true },
    { id:'downloads',    name:'旧安装包',         desc:'Downloads 中 90 天前的安装包', path: path.join(h,'Downloads'),                                                                       safe:false },
  ]
}

ipcMain.handle('scan-junk', async () => {
  const locs = getJunkLocs()
  const results = []
  for (const loc of locs) {
    const exists = fs.existsSync(loc.path)
    const size   = exists ? await getDirSize(loc.path) : 0
    results.push({ ...loc, exists, size, sizeStr: fmtBytes(size) })
  }
  return { success: true, items: results }
})

ipcMain.handle('clean-files', async (_e, locations) => {
  let total = 0
  const errors = []
  for (const loc of locations) {
    try {
      const before = await getDirSize(loc.path)
      const esc = loc.path.replace(/'/g, "''")
      await run(`powershell -NoProfile -Command "Remove-Item -Path '${esc}\\*' -Recurse -Force -ErrorAction SilentlyContinue"`)
      total += before
    } catch (e) { errors.push(e.message) }
  }
  return { success: true, cleaned: total, errors }
})

/* ── directory scan ──────────────────────────────────────────────────── */
ipcMain.handle('scan-directories', async (_e, rootPath) => {
  try {
    const esc = rootPath.replace(/'/g, "''")
    const out = await run(
      `powershell -NoProfile -Command "Get-ChildItem -Path '${esc}' -Directory -ErrorAction SilentlyContinue | ` +
      `ForEach-Object { $s=(Get-ChildItem $_.FullName -Recurse -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum; Write-Output ($_.FullName+'|'+$s) }"`
    )
    const dirs = out.trim().split('\n').filter(l => l.includes('|')).map(l => {
      const idx = l.lastIndexOf('|')
      return { path: l.slice(0, idx).trim(), size: parseInt(l.slice(idx + 1)) || 0 }
    })
    dirs.sort((a, b) => b.size - a.size)
    return { success: true, dirs: dirs.slice(0, 15).map(d => ({ ...d, sizeStr: fmtBytes(d.size) })) }
  } catch (e) { return { success: false, error: e.message } }
})

/* ── big files ───────────────────────────────────────────────────────── */
ipcMain.handle('find-big-files', async (_e, { rootPath, minSizeMB = 100 }) => {
  const minBytes = minSizeMB * 1024 * 1024
  const esc = rootPath.replace(/'/g, "''")
  try {
    const out = await run(
      `powershell -NoProfile -Command "Get-ChildItem -Path '${esc}' -Recurse -File -ErrorAction SilentlyContinue ` +
      `| Where-Object { $_.Length -ge ${minBytes} } | Sort-Object Length -Desc | Select-Object -First 60 ` +
      `| ForEach-Object { Write-Output ($_.FullName+'|'+$_.Length+'|'+$_.LastWriteTime.ToString('yyyy-MM-dd')+'|'+$_.Extension) }"`
    )
    const files = out.trim().split('\n').filter(l => l.includes('|')).map(l => {
      const p = l.trim().split('|')
      return { path: p[0], size: parseInt(p[1]) || 0, modified: p[2], ext: p[3], sizeStr: fmtBytes(parseInt(p[1]) || 0) }
    })
    return { success: true, files }
  } catch (e) { return { success: false, error: e.message } }
})

/* ── duplicates ──────────────────────────────────────────────────────── */
ipcMain.handle('find-duplicates', async (_e, rootPath) => {
  const esc = rootPath.replace(/'/g, "''")
  try {
    const out = await run(
      `powershell -NoProfile -Command "Get-ChildItem -Path '${esc}' -Recurse -File -ErrorAction SilentlyContinue ` +
      `| Where-Object { $_.Length -gt 1MB } | Group-Object Length | Where-Object { $_.Count -gt 1 } ` +
      `| Select-Object -First 20 | ForEach-Object { $_.Group | ForEach-Object { Write-Output ($_.FullName+'|'+$_.Length) } }"`
    )
    const files = out.trim().split('\n').filter(l => l.includes('|')).map(l => {
      const idx = l.lastIndexOf('|')
      const s = parseInt(l.slice(idx + 1)) || 0
      return { path: l.slice(0, idx).trim(), size: s, sizeStr: fmtBytes(s) }
    })
    return { success: true, files }
  } catch (e) { return { success: false, error: e.message } }
})

/* ── installed apps ──────────────────────────────────────────────────── */
ipcMain.handle('get-installed-apps', async () => {
  try {
    const registry = require('./src/main/registry')
    const apps = await registry.getInstalledApps()
    return {
      success: true,
      apps: apps.map(a => ({
        name: a.name, publisher: a.publisher, version: a.version,
        installDate: a.installed, size: Math.round(a.sizeBytes / 1024),
        sizeStr: fmtBytes(a.sizeBytes), uninstall: a.uninstallString
      }))
    }
  } catch (e) {
    const uninstallKeys = [
      'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    ]
    const apps = new Map()
    for (const key of uninstallKeys) {
      try {
        const out = await run(`reg query "${key}"`)
        for (const sk of out.split('\n').map(l => l.trim()).filter(l => l.startsWith('HKEY'))) {
          try {
            const d = await run(`reg query "${sk}"`)
            const gv = k => { const m = d.match(new RegExp(k + '\\s+REG_SZ\\s+(.+)')); return m ? m[1].trim() : '' }
            const gd = k => { const m = d.match(new RegExp(k + '\\s+REG_DWORD\\s+(.+)')); return m ? m[1].trim() : '' }
            const name = gv('DisplayName')
            if (name && !apps.has(name) && !gd('SystemComponent')) {
              apps.set(name, { name, size: parseInt(gv('EstimatedSize')) || 0,
                installDate: gv('InstallDate'), publisher: gv('Publisher'), uninstall: gv('UninstallString') })
            }
          } catch {}
        }
      } catch {}
    }
    return { success: true, apps: [...apps.values()].sort((a, b) => b.size - a.size) }
  }
})

/* ── migrate ─────────────────────────────────────────────────────────── */
ipcMain.handle('migrate-directory', async (_e, { src, dst }) => {
  try {
    const eSrc = src.replace(/'/g, "''")
    const eDst = dst.replace(/'/g, "''")
    await run(`powershell -NoProfile -Command "Copy-Item -Path '${eSrc}' -Destination '${eDst}' -Recurse -Force"`)
    await run(`powershell -NoProfile -Command "Remove-Item -Path '${eSrc}' -Recurse -Force"`)
    await run(`cmd /c mklink /J "${src}" "${dst}"`)
    return { success: true }
  } catch (e) { return { success: false, error: e.message } }
})

/* ── utilities ───────────────────────────────────────────────────────── */
ipcMain.handle('open-path', async (_e, filePath) => {
  shell.showItemInFolder(filePath)
  return { success: true }
})

/* ── clean:* (cleaner.js) ────────────────────────────────────────────── */
ipcMain.handle('clean:scan', async () => {
  try {
    const result = await cleaner.scanJunk({ whitelist: settings?.get('whitelist') })
    // renderer expects array directly: [{id,icon,name,description,bytes,safe}]
    return (result.items || []).map(it => ({
      id:          it.id,
      icon:        it.icon,
      name:        it.name,
      description: it.desc || it.description || '',
      bytes:       it.sizeBytes || it.size || 0,
      safe:        it.safe,
    }))
  } catch (e) { return [] }
})

let cleaning = false
ipcMain.handle('clean:execute', async (event, { ids } = {}) => {
  if (cleaning) return { error: '已有清理任务正在运行。' }
  cleaning = true
  try {
    return await cleaner.executeClean({
      ids,
      whitelist: settings?.get('whitelist'),
      onProgress(progress) {
        if (!event.sender.isDestroyed()) event.sender.send('clean:progress', progress)
      },
    })
  } catch (error) { return { error: error.message } }
  finally { cleaning = false }
})

/* ── migrate:* (migrator.js) ─────────────────────────────────────────── */
ipcMain.handle('migrate:listApps', async () => {
  const apps = await migrator.listMigratableApps()
  return apps.map(candidate => ({
    key: candidate.key,
    name: candidate.label,
    bytes: candidate.sizeBytes,
    sourcePath: candidate.sourcePath,
  }))
})

ipcMain.handle('migrate:start', async (event, opts = {}) => {
  try {
    const { key, sourcePath, targetDirectory, doBackup, doJunction } = opts
    const result = await migrator.startMigration(
      { key, sourcePath, targetDirectory, doBackup, doJunction },
      progress => { if (!event.sender.isDestroyed()) event.sender.send('migrate:progress', progress) }
    )
    return { success: !result?.cancelled, ...result }
  } catch (e) { return { success: false, error: e.message } }
})

ipcMain.handle('migrate:cancel', () => {
  migrator.cancelMigration()
  return { success: true }
})
ipcMain.handle('apps:list', async () => {
  const [installed, lastUsedApps] = await Promise.all([
    registry.getInstalledApps(),
    registry.getLastUsedApps(),
  ])
  const now = Date.now()
  return installed.map(a => {
    const appName = a.name.toLowerCase()
    const pf = lastUsedApps.find(({ processName }) => {
      const executable = processName.toLowerCase().replace(/\.exe$/, '')
      return executable.length >= 3 && appName.includes(executable)
    })
    const lastUsed = pf?.lastUsed
    return {
      id: a.id,
      name: a.name,
      publisher: a.publisher,
      version: a.version,
      installLocation: a.installLocation,
      isSystem: a.isSystem,
      uninstallable: Boolean(!a.isSystem && a.uninstallString && a.registrations?.length),
      bytes: a.sizeBytes,
      installDate: a.installed || null,
      lastUsed: lastUsed?.toISOString() || null,
      daysSince: lastUsed ? Math.max(0, Math.floor((now - lastUsed.getTime()) / 86400000)) : null,
    }
  })
})

ipcMain.handle('apps:uninstall', (_e, { id, pendingId } = {}) => appUninstaller.uninstall(id, { pendingId }))
ipcMain.handle('apps:cleanup', (_e, { cleanupId, ids } = {}) =>
  appUninstaller.cleanup(cleanupId, ids, { whitelist: whitelistEntries().map(whitelistPath).filter(Boolean) }))

/* ── disk analysis ───────────────────────────────────────────────────── */
async function listAnalysisDrives() {
  const drives = await registry.getDrives({ includeRemovable: true })
  return drives.filter(drive => /^[a-z]:$/i.test(drive.letter) && drive.size > 0)
    .sort((a, b) => a.letter.localeCompare(b.letter))
}

function summarizeDrives(drives) {
  if (!drives.length) return null
  let totalBytes = 0, freeBytes = 0
  for (const drive of drives) {
    totalBytes += drive.size
    freeBytes += Math.max(0, Math.min(drive.free, drive.size))
  }
  const usedBytes = totalBytes - freeBytes
  return { totalBytes, usedBytes, freeBytes, usedPct: Math.round(usedBytes / totalBytes * 100) }
}

function diskDirectoryPage(directory, offset, limit) {
  const start = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0
  const pageSize = Number.isSafeInteger(limit) ? Math.max(1, Math.min(500, limit)) : 200
  return {
    ...directory,
    items: directory.items.slice(start, start + pageSize),
    totalItems: directory.items.length,
    offset: start,
  }
}

ipcMain.handle('disk:listDrives', listAnalysisDrives)
ipcMain.handle('disk:startScan', async (event, { rootPath, limit } = {}) => {
  if (typeof rootPath !== 'string' || !/^[a-z]:\\$/i.test(rootPath)) {
    throw new Error('请选择本机磁盘盘符。')
  }
  const directory = await diskAnalyzer.startScan(rootPath, progress => {
    if (!event.sender.isDestroyed()) {
      event.sender.send('disk:progress', {
        rootPath, files: progress.count, dirs: progress.scannedDirs, skipped: progress.skipped,
      })
    }
  })
  return diskDirectoryPage(directory, 0, limit)
})

ipcMain.handle('disk:scanDir', async (_event, { dirPath, offset, limit } = {}) => {
  const directory = await diskAnalyzer.readDirectory(dirPath)
  return diskDirectoryPage(directory, offset, limit)
})

ipcMain.handle('search:status', () => fileSearch.status())
ipcMain.handle('search:refresh', () => fileSearch.refresh())
ipcMain.handle('search:query', (_event, options) => fileSearch.search(options))

function searchResultPath(filePath) {
  if (typeof filePath !== 'string' || !/^[a-z]:\\/i.test(filePath) || filePath.includes('\0')) {
    throw new Error('无效的文件路径。')
  }
  return filePath
}

ipcMain.handle('search:open', async (_event, { path: filePath, reveal = false } = {}) => {
  const location = searchResultPath(filePath)
  try {
    await fs.promises.lstat(location)
  } catch {
    throw new Error('文件可能已移动或删除，请刷新索引。')
  }
  if (reveal) shell.showItemInFolder(location)
  else if (await shell.openPath(location)) throw new Error('无法打开此文件。')
})

ipcMain.handle('search:copyPath', (_event, { path: filePath } = {}) => {
  clipboard.writeText(searchResultPath(filePath))
})

const scanResults = { bigfiles: new Map(), dup: new Map() }
let scanningFiles = false
let recyclingScanResults = false
const protectedFolders = [windowsRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
  process.env.ProgramW6432, process.env.ProgramData].filter(Boolean).map(folder => path.resolve(folder).toLowerCase())

function canRecycleScanFile(filePath) {
  const normalized = path.resolve(filePath).toLowerCase()
  if (protectedFolders.some(folder => normalized === folder || normalized.startsWith(folder + path.sep))) return false
  const relative = normalized.slice(path.parse(normalized).root.length)
  return !/^(?:\$recycle\.bin|system volume information|recovery|windowsapps|program files(?: \(x86\))?|programdata)(?:\\|$)/.test(relative) &&
    !/^(?:pagefile\.sys|hiberfil\.sys|swapfile\.sys|bootmgr|bootnxt)$/.test(relative)
}

function fileScanRow(file) {
  return {
    name: file.name || path.basename(file.path), path: file.path, ext: file.ext,
    bytes: file.sizeBytes ?? file.size, mtime: file.modified, deletable: canRecycleScanFile(file.path),
  }
}

function duplicateDriveSignature(drives) {
  return drives.map(drive => [drive.letter, drive.size, drive.label].join(':')).join('|')
}

async function estimateDuplicateScan() {
  const drives = await listAnalysisDrives()
  const total = summarizeDrives(drives)
  if (!total) return null
  const previous = settings?.get('duplicateFullScanTiming')
  const historical = previous?.signature === duplicateDriveSignature(drives) &&
    Number.isFinite(previous.durationMs) && previous.durationMs > 0 &&
    Math.abs(total.usedBytes - previous.usedBytes) <= Math.max(20 * (1024 ** 3), total.usedBytes * .2)
  const usedGB = total.usedBytes / (1024 ** 3)
  // Estimate from used space until this set of drives has been scanned once.
  const seconds = historical ? previous.durationMs / 1000 : Math.max(15, 10 + usedGB * .1 + drives.length * 4)
  return {
    minSeconds: Math.max(5, Math.floor(seconds * (historical ? .75 : .45))),
    maxSeconds: Math.ceil(seconds * (historical ? 1.5 : 2.5)),
    historical: Boolean(historical),
  }
}

async function duplicateDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new Error('请选择要分析的文件夹。')
  }
  try {
    const resolved = await fs.promises.realpath(directory)
    if (!(await fs.promises.stat(resolved)).isDirectory()) throw new Error()
    return resolved
  } catch {
    throw new Error('无法访问所选文件夹，请重新选择。')
  }
}

async function scanLocalFiles(kind, event, { minMB = 100, drives, directory } = {}) {
  if (scanningFiles || recyclingScanResults) throw new Error('已有文件扫描或回收任务正在进行。')
  scanningFiles = true
  scanResults[kind] = new Map()
  const startedAt = Date.now()
  try {
    const selectedDirectory = kind === 'dup' && directory ? await duplicateDirectory(directory) : null
    let localDrives = selectedDirectory ? [] : await listAnalysisDrives()
    const requestedDrives = Array.isArray(drives) && drives.length > 0
    if (!selectedDirectory && requestedDrives) {
      const requested = new Set(drives.filter(drive => typeof drive === 'string')
        .map(drive => drive.toUpperCase().replace(/[\\/]$/, '')))
      localDrives = localDrives.filter(drive => requested.has(drive.letter))
    }
    if (!selectedDirectory && !localDrives.length) throw new Error('未检测到可扫描的本地磁盘。')
    const roots = selectedDirectory ? [selectedDirectory] : localDrives.map(drive => drive.letter + '\\')
    const options = { roots, minMB }
    const progress = update => {
      if (!event.sender.isDestroyed()) event.sender.send('scan:progress', { ...update, kind })
    }
    if (kind === 'bigfiles') {
      const { files: raw, ...stats } = await scanner.findBigFiles(options, progress)
      const files = raw.map(fileScanRow)
      scanResults.bigfiles = new Map(files.map(file => [file.path, { file }]))
      return { ...stats, files }
    }

    const { groups: raw, ...stats } = await scanner.findDuplicates(options, progress)
    const groups = raw.map(group => ({ hash: group.hash, bytes: group.sizeBytes, files: group.files.map(fileScanRow) }))
    scanResults.dup = new Map(groups.flatMap(group => group.files.map(file => [file.path, { file, group }])))
    const durationMs = Date.now() - startedAt
    if (!selectedDirectory && !requestedDrives && !stats.failedRoots?.length) {
      settings?.set('duplicateFullScanTiming', {
        signature: duplicateDriveSignature(localDrives), durationMs, usedBytes: summarizeDrives(localDrives).usedBytes,
      })
    }
    return { ...stats, groups, durationMs }
  } finally {
    scanningFiles = false
  }
}

ipcMain.handle('bigfiles:find', (event, options) => scanLocalFiles('bigfiles', event, options))
ipcMain.handle('dup:find', (event, options) => scanLocalFiles('dup', event, options))
ipcMain.handle('dup:estimate', estimateDuplicateScan)

/* ── settings:* / whitelist:* ───────────────────────────────────────── */
ipcMain.handle('settings:getAll', () => {
  try { return settings ? settings.getAll() : {} }
  catch (e) { return {} }
})

ipcMain.handle('settings:set', (_e, { key, value }) => {
  try { if (settings) settings.set(key, value); return { success: true } }
  catch (e) { return { success: false, error: e.message } }
})

function whitelistEntries() {
  const entries = settings?.get('whitelist')
  return Array.isArray(entries) ? entries : []
}

const whitelistPath = entry => typeof entry === 'string' ? entry : entry?.path
const comparablePath = location => path.resolve(location).toLowerCase()
ipcMain.handle('whitelist:get', whitelistEntries)

ipcMain.handle('whitelist:add', async (_e, { path: location } = {}) => {
  try {
    if (typeof location !== 'string' || !path.isAbsolute(location)) throw new Error('请输入完整路径或选择目录。')
    location = await fs.promises.realpath(location)
    const entries = whitelistEntries()
    if (!entries.some(entry => whitelistPath(entry) && comparablePath(whitelistPath(entry)) === comparablePath(location))) {
      settings?.set('whitelist', [...entries, location])
    }
    return { success: true }
  } catch (error) { return { success: false, error: error.code ? '无法读取所选路径。' : error.message } }
})

ipcMain.handle('whitelist:remove', (_e, { path: location } = {}) => {
  try {
    if (typeof location !== 'string') throw new Error('无效的白名单路径。')
    settings?.set('whitelist', whitelistEntries().filter(entry => whitelistPath(entry) !== location))
    return { success: true }
  }
  catch (e) { return { success: false, error: e.message } }
})
/* ── dialog / shell ──────────────────────────────────────────────────── */
ipcMain.handle('dialog:openDir', async (_event, { key, sourcePath, purpose } = {}) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: purpose === 'duplicates' ? '选择要查找重复文件的目录' :
      purpose === 'whitelist' ? '选择需要加入白名单的目录' :
      sourcePath ? '选择其他磁盘上的目标位置' : '选择目标文件夹',
  })
  if (result.canceled) return null
  const targetDirectory = result.filePaths[0]
  if (purpose === 'duplicates' || purpose === 'whitelist') return duplicateDirectory(targetDirectory)
  if (!sourcePath) return targetDirectory
  try {
    const targetPath = await migrator.getMigrationTarget({ key, sourcePath, targetDirectory })
    return { targetDirectory, targetPath }
  } catch (error) {
    return { error: error.message }
  }
})

ipcMain.handle('shell:open', (_e, filePath) => {
  shell.openPath(filePath)
})

ipcMain.handle('shell:openDirectory', async (_event, { path: location } = {}) => {
  try {
    if (typeof location !== 'string' || !path.isAbsolute(location) ||
      !(await fs.promises.stat(location)).isDirectory()) {
      return { success: false, error: '目录无效或已不存在。' }
    }
    const error = await shell.openPath(location)
    return error ? { success: false, error: '无法在资源管理器中打开该目录。' } : { success: true }
  } catch { return { success: false, error: '目录不存在或无法访问。' } }
})
/* ── sys:* (namespaced, backed by sysinfo.js) ────────────────────────── */
async function readDashboardCpu() {
  const cpu = await sysinfo.getCpuInfo().catch(() => null)
  return cpu?.threads > 0 ? { usagePct: cpu.loadPct, model: cpu.name, cores: cpu.threads } : null
}

ipcMain.handle('sys:getCpu', readDashboardCpu)
ipcMain.handle('sys:getInfo', async () => {
  const [disks, memory, processor] = await Promise.allSettled([
    listAnalysisDrives(), sysinfo.getMemoryInfo(), readDashboardCpu(),
  ])
  const drives = disks.value || []
  const systemDisk = drives.find(drive => drive.letter === (process.env.SystemDrive || 'C:').toUpperCase())
  const mem = memory.value
  const cpu = processor.value
  const gb = bytes => +(bytes / 1073741824).toFixed(1)
  return {
    success: true,
    disk: systemDisk ? {
      totalGB: gb(systemDisk.size), usedGB: gb(systemDisk.size - systemDisk.free), freeGB: gb(systemDisk.free),
      usedPct: Math.round((1 - systemDisk.free / systemDisk.size) * 100),
    } : null,
    ram: mem?.totalMB > 0 ? {
      totalGB: gb(mem.totalMB * 1048576), usedGB: gb(mem.usedMB * 1048576), freeGB: gb(mem.freeMB * 1048576),
      usedPct: mem.pct,
    } : null,
    cpu: cpu || null,
    drives,
    diskTotal: summarizeDrives(drives),
  }
})

ipcMain.handle('sys:getProcesses', async () => {
  const procs = await sysinfo.getProcesses()
  return procs.map(p => ({ ...p, cpu: p.cpuPct }))
})

ipcMain.handle('sys:getStartupItems', () => sysinfo.getStartupItems())

ipcMain.handle('sys:disableStartup', async (_e, item) => {
  try { return await sysinfo.disableStartup(item) }
  catch (e) { return { success: false, error: e.message } }
})

ipcMain.handle('sys:killProcess', async (_e, { pid }) => {
  try { return await sysinfo.killProcess({ pid }) }
  catch (e) { return { success: false, error: e.message } }
})

/* ── memory / CPU optimisation (sysinfo.js) ──────────────────────────── */
ipcMain.handle('sys:getOptimizationSuggestions', async () => {
  try { return { success: true, ...await sysinfo.getOptimizationSuggestions() } }
  catch (e) { return { success: false, error: e.message, suggestions: [] } }
})

ipcMain.handle('sys:freeMemory', async () => {
  try { return await sysinfo.freeMemory() }
  catch (e) { return { success: false, error: e.message } }
})

ipcMain.handle('sys:getSuggestedProcessesToKill', async () => {
  try { return { success: true, processes: await sysinfo.getSuggestedProcessesToKill() } }
  catch (e) { return { success: false, error: e.message, processes: [] } }
})

/* ── Windows services (sysinfo.js) ───────────────────────────────────── */
ipcMain.handle('sys:getServices', async () => {
  try { return { success: true, services: await sysinfo.getWindowsServices() } }
  catch (e) { return { success: false, error: e.message, services: [] } }
})

ipcMain.handle('sys:controlService', async (_e, { name, action }) => {
  try { return await sysinfo.controlService(name, action) }
  catch (e) { return { success: false, error: e.message } }
})

/* ── bigfiles:delete / dup:delete — move to recycle bin ──────────────── */
async function trashScanResults(kind, paths) {
  if (scanningFiles || recyclingScanResults) throw new Error('已有文件扫描或回收任务正在进行。')
  if (!Array.isArray(paths) || !paths.length || paths.some(file => typeof file !== 'string')) {
    throw new Error('请先选择要移入回收站的文件。')
  }
  const selected = new Set(paths)
  const results = scanResults[kind]
  const excluded = whitelistEntries().map(whitelistPath)
    .filter(location => typeof location === 'string' && path.isAbsolute(location))
    .map(comparablePath)
  const groups = new Set()
  for (const filePath of selected) {
    const result = results.get(filePath)
    if (!result?.file.deletable) throw new Error('选择中有系统文件或已失效的结果，请重新扫描。')
    const normalized = comparablePath(filePath)
    if (excluded.some(location => normalized === location ||
      normalized.startsWith(location.endsWith(path.sep) ? location : location + path.sep))) {
      throw new Error('选择中有受白名单保护的文件。')
    }
    if (result.group) groups.add(result.group)
  }
  const deletedPaths = []
  recyclingScanResults = true
  try {
    for (const group of groups) {
      const candidates = group.files.filter(file => !selected.has(file.path) && results.has(file.path))
      let hasCopy = false
      for (const file of candidates) {
        if (await scanFileIsCurrent(file)) { hasCopy = true; break }
      }
      if (!hasCopy) throw new Error('每组重复文件需保留至少一份未变更的文件，请重新扫描。')
    }
    for (const filePath of selected) {
      try {
        const result = results.get(filePath)
        if (!await scanFileIsCurrent(result.file)) continue
        await shell.trashItem(filePath)
        results.delete(filePath)
        scanResults[kind === 'dup' ? 'bigfiles' : 'dup'].delete(filePath)
        deletedPaths.push(filePath)
      } catch {}
    }
  } finally {
    recyclingScanResults = false
  }
  const failed = selected.size - deletedPaths.length
  return { success: !failed, deleted: deletedPaths.length, failed, deletedPaths }
}

async function scanFileIsCurrent(file) {
  try {
    const [stat, realPath] = await Promise.all([fs.promises.lstat(file.path), fs.promises.realpath(file.path)])
    return stat.isFile() && realPath.toLowerCase() === file.path.toLowerCase() &&
      stat.size === file.bytes && Math.abs(stat.mtimeMs - new Date(file.mtime).getTime()) < 2
  } catch {
    return false
  }
}

ipcMain.handle('bigfiles:delete', (_e, { paths } = {}) => trashScanResults('bigfiles', paths))
ipcMain.handle('dup:delete',      (_e, { paths } = {}) => trashScanResults('dup', paths))

/* ── icon helpers ─────────────────────────────────────────────────────── */
// Resolve a bare process name like "chrome.exe" to its full path via `where`.
const _iconPathCache = new Map()
async function resolveExePath(nameOrPath) {
  if (!nameOrPath) return null
  if (nameOrPath.includes('\\') || nameOrPath.includes('/')) return nameOrPath
  const key = nameOrPath.toLowerCase()
  if (_iconPathCache.has(key)) return _iconPathCache.get(key)
  try {
    const name = nameOrPath.endsWith('.exe') ? nameOrPath : nameOrPath + '.exe'
    const { stdout } = await require('child_process').execFile(
      'where', [name], { windowsHide: true, timeout: 3000 }
    )
    const resolved = stdout.trim().split(/\r?\n/)[0]
    _iconPathCache.set(key, resolved || null)
    return resolved || null
  } catch {
    _iconPathCache.set(key, null)
    return null
  }
}

// Returns a 32×32 base64 PNG data-URL for a file/exe path, or null on error.
async function getIconDataUrl(filePath, size = 32) {
  try {
    if (!filePath || typeof filePath !== 'string') return null
    // Strip surrounding quotes and leading exe args (e.g. "C:\foo\bar.exe" --flag)
    const stripped = filePath.trim().replace(/^"([^"]+)".*$/, '$1').replace(/^(\S+\.exe)\s+.*$/i, '$1')
    const resolved = await resolveExePath(stripped)
    if (!resolved) return null
    const img = await app.getFileIcon(resolved, { size: size >= 48 ? 'large' : 'normal' })
    if (img.isEmpty()) return null
    return img.resize({ width: size, height: size }).toDataURL()
  } catch { return null }
}

ipcMain.handle('icon:getForPath', async (_e, { path: filePath, size = 32 } = {}) => {
  return getIconDataUrl(filePath, size)
})

// Batch: [{id, path}] → [{id, dataUrl}]
ipcMain.handle('icon:getBatch', async (_e, items = []) => {
  if (!Array.isArray(items)) return []
  const results = await Promise.all(
    items.slice(0, 60).map(async ({ id, path: filePath }) => ({
      id,
      dataUrl: await getIconDataUrl(filePath, 32),
    }))
  )
  return results
})

/* ── shell:openFolder — reveal file in Explorer ──────────────────────── */
ipcMain.handle('shell:openFolder', (_e, { path: p } = {}) => {
  try {
    if (p) shell.showItemInFolder(p)
    return { success: true }
  } catch (e) { return { success: false, error: e.message } }
})


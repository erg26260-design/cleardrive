'use strict';

const { execFile } = require('child_process');
const os = require('os');
const path = require('path');
const { setTimeout: delay } = require('timers/promises');
const { promisify } = require('util');
const { getDrives } = require('./registry');
const { systemExecutable, runPowerShell, runWindowsHelper, runWindowsScript } = require('./windows');

const execFileAsync = promisify(execFile);

/** Processes treated as OS-critical — never suggest killing */
const SYSTEM_PROCESSES = new Set([
  'svchost', 'lsass', 'csrss', 'winlogon', 'smss', 'wininit',
  'services', 'Registry', 'System', 'Idle', 'dwm', 'fontdrvhost',
  'ntoskrnl', 'MsMpEng', 'WmiPrvSE', 'spoolsv', 'explorer',
  'taskhostw', 'sihost', 'ctfmon', 'conhost', 'runtimebroker',
  'securityhealthsystray', 'SecurityHealthService', 'Secure System',
  'Memory Compression',
].map(name => name.toLowerCase()));

/**
 * Non-essential background processes safe to suggest killing or disabling
 * to free RAM and CPU on memory-constrained machines.
 */
const BLOATWARE_HINTS = {
  SearchIndexer:      'Windows Search indexer — high disk I/O; disable if Start search is rarely used',
  OneDrive:           'OneDrive sync — disable if not actively using cloud storage',
  Teams:              'Microsoft Teams — ~200 MB RAM at idle; remove from startup',
  Skype:              'Skype — high background resource use; remove from startup',
  Cortana:            'Cortana — background AI assistant; disable via Settings > Search',
  YourPhone:          'Phone Link — background CPU drain; disable if not syncing with Android',
  GameBarFTServer:    'Xbox Game Bar server — not needed unless gaming',
  SearchApp:          'Windows Search UI — high memory; safe to kill (Windows restarts it)',
  msedge:             'Microsoft Edge background — disable "Startup boost" inside Edge settings',
  AdobeUpdateService: 'Adobe Update Service — only needed when updating Adobe products',
  AdobeARMservice:    'Adobe Acrobat Updater — disable if Acrobat is updated rarely',
  iTunesHelper:       'iTunes Helper — not needed unless actively syncing iOS devices',
  Dropbox:            'Dropbox — disable startup if not syncing files frequently',
  GoogleCrashHandler: 'Google Crash Handler — not needed during normal use',
  steam:              'Steam — disable startup if not gaming every day',
  Discord:            'Discord — disable startup; launch manually when needed',
  Spotify:            'Spotify — disable startup; app launches quickly on demand',
  CCXProcess:         'Adobe Creative Cloud — heavy startup; disable if not in daily use',
  AdobeIPCBroker:     'Adobe IPC Broker — idle CPU use; safe to kill between Adobe sessions',
  EpicGamesLauncher:  'Epic Games Launcher — disable startup; open on demand instead',
  upc:                'Ubisoft Connect — disable startup; open on demand instead',
  Origin:             'EA Origin / EA App — disable startup; high background resource use',
  everything:         'Everything search indexer — stop temporarily to free disk I/O',
};

async function runPS(script, timeout = 12000) {
  return (await runPowerShell(script, { timeout })).trim();
}

/** Escape a value for safe embedding inside a PowerShell single-quoted string */
function psEscape(s) {
  return String(s).replace(/'/g, "''");
}

// ---------------------------------------------------------------------------
// 1. getDiskInfo
// ---------------------------------------------------------------------------
async function getDiskInfo() {
  const volumes = await getDrives({ includeRemovable: true });
  const drives = volumes.map(volume => {
    const total = volume.size;
    const used = Math.max(0, total - volume.free);
    return {
      letter: volume.letter[0], total, used, free: volume.free,
      pct: total > 0 ? Math.round(used / total * 100) : 0,
    };
  });
  return {
    drives,
    cDrive: drives.find(drive => drive.letter === 'C'),
    dDrive: drives.find(drive => drive.letter === 'D') || null,
  };
}

// ---------------------------------------------------------------------------
// 2. getProcesses
// ---------------------------------------------------------------------------
function processRow({ name, pid, cpuPct, ramMB, system }) {
  const knownSystem = SYSTEM_PROCESSES.has(name.toLowerCase());
  return {
    name, pid, cpuPct, ramMB,
    type: system || knownSystem ? 'system' : 'user',
    suggestion: BLOATWARE_HINTS[name] || null,
    execPath: name.toLowerCase().endsWith('.exe') ? name : name + '.exe',
  };
}

const nativeCommand = { timeout: 7000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };

let windowsConsoleEncoding;
async function readWindowsCommand(executable, args) {
  const { stdout } = await execFileAsync(systemExecutable(executable), args, {
    ...nativeCommand, encoding: 'buffer',
  });
  const utf8 = stdout.toString('utf8');
  if (!utf8.includes('\ufffd')) return utf8;

  windowsConsoleEncoding ??= execFileAsync(systemExecutable('reg.exe'), [
    'query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP',
  ], nativeCommand).then(({ stdout }) => {
    const code = stdout.match(/\bOEMCP\s+REG_SZ\s+(\d+)/)?.[1];
    const encodings = { 866: 'ibm866', 874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5' };
    return encodings[code] || 'windows-1252';
  }).catch(() => 'windows-1252');
  return new TextDecoder(await windowsConsoleEncoding).decode(stdout);
}

async function tasklistProcesses() {
  const rows = await readWindowsCommand('tasklist.exe', ['/FO', 'CSV', '/NH']);
  return rows.trim().split(/\r?\n/).flatMap(line => {
    const fields = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map(match => match[1].replace(/""/g, '"'));
    const pid = Number(fields[1]);
    if (fields.length !== 5 || !Number.isSafeInteger(pid) || pid <= 0) return [];
    const name = fields[0].replace(/\.exe$/i, '');
    const kilobytes = fields[4].replace(/[^\d]/g, '');
    return [processRow({
      name, pid, cpuPct: null, ramMB: kilobytes ? Number(kilobytes) / 1024 : null,
      system: fields[3] === '0',
    })];
  });
}

let processSample;
function getProcesses() {
  processSample ??= readProcesses().finally(() => { processSample = undefined; });
  return processSample;
}

async function readProcesses() {
  const processes = await runWindowsHelper('processes').catch(() => null)
    || await runWindowsScript('windows-performance.cs', '[WindowsPerformance]::WriteProcesses()').catch(() => null);
  if (Array.isArray(processes) && processes.length) return processes.map(processRow);

  try {
    const fallback = await tasklistProcesses();
    if (fallback.length) return fallback;
  } catch {}
  throw new Error('无法读取 Windows 运行进程。');
}

// ---------------------------------------------------------------------------
// 3. getStartupItems
// ---------------------------------------------------------------------------
const protectedStartupNames = new Set([...SYSTEM_PROCESSES, 'securityhealth', 'windowsdefender']);

function isProtectedStartupName(name) {
  const normalized = name.toLowerCase();
  return protectedStartupNames.has(normalized) ||
    protectedStartupNames.has(normalized.replace(/\.(?:exe|lnk)$/i, ''));
}

let startupSample;
function getStartupItems() {
  if (!startupSample) {
    const sample = readStartupItems().finally(() => {
      if (startupSample === sample) startupSample = undefined;
    });
    startupSample = sample;
  }
  return startupSample;
}

async function readStartupItems() {
  const items = await runWindowsHelper('startup-items').catch(() =>
    runWindowsScript('windows-performance.cs', '[WindowsPerformance]::WriteStartupItems()'))
    .catch(() => null);
  if (!Array.isArray(items)) throw new Error('无法读取 Windows 开机启动项。');
  return items.map(item => {
    const isSystem = item.isSystem || isProtectedStartupName(item.name);
    return { ...item, isSystem, canDisable: item.canDisable && !isSystem };
  });
}

// ---------------------------------------------------------------------------
// 4. disableStartup
// ---------------------------------------------------------------------------
async function disableStartup({ name, location, type, enable, fileName } = {}) {
  if ((type !== 'registry' && type !== 'folder') || typeof enable !== 'boolean' ||
      typeof name !== 'string' || !name.trim() || typeof location !== 'string' ||
      !location.trim() || isProtectedStartupName(name) ||
      (type === 'folder' && (typeof fileName !== 'string' || !fileName.trim()))) {
    return { success: false, error: '无法更改此开机启动项。' };
  }
  const payload = Buffer.from(JSON.stringify({ name, location, type, enable, fileName })).toString('base64');
  try {
    const result = await runWindowsHelper('startup-approval', [payload]).catch(() =>
      runWindowsScript('windows-performance.cs', `[WindowsPerformance]::SetStartupApproval('${payload}')`));
    if (result?.success) startupSample = undefined;
    return result;
  } catch {
    return { success: false, error: '无法更改开机启动项，请检查 Windows 权限。' };
  }
}

// ---------------------------------------------------------------------------
// 5. killProcess
// ---------------------------------------------------------------------------
async function killProcess({ pid }) {
  if (!Number.isSafeInteger(Number(pid)) || Number(pid) < 5 || Number(pid) === process.pid) {
    return { success: false, error: '无法结束此进程。' };
  }
  try {
    const item = (await readProcesses()).find(current => current.pid === Number(pid));
    if (!item || item.type === 'system') return { success: false, error: '无法结束此进程。' };
    await execFileAsync(systemExecutable('taskkill.exe'), ['/PID', String(item.pid), '/F'], nativeCommand);
    return { success: true };
  } catch {
    return { success: false, error: '无法结束进程，请检查 Windows 权限。' };
  }
}

// ---------------------------------------------------------------------------
// 9. getMemoryInfo  (memory/CPU optimization feature)
// ---------------------------------------------------------------------------
async function getMemoryInfo() {
  const totalMB = os.totalmem() / 1024 ** 2;
  const freeMB = os.freemem() / 1024 ** 2;
  if (!Number.isFinite(totalMB) || totalMB <= 0 || !Number.isFinite(freeMB)) {
    throw new Error('无法读取系统内存。');
  }
  const usedMB = Math.max(0, totalMB - freeMB);
  return { totalMB, freeMB, usedMB, pct: Math.round(usedMB / totalMB * 100) };
}

// ---------------------------------------------------------------------------
// 10. getCpuInfo
// ---------------------------------------------------------------------------
function getCpuTimes(cpus) {
  return cpus.reduce((result, cpu) => {
    result.idle += cpu.times.idle;
    result.total += Object.values(cpu.times).reduce((sum, ticks) => sum + ticks, 0);
    return result;
  }, { idle: 0, total: 0 });
}

let cpuSample;
async function getCpuInfo() {
  if (!cpuSample) {
    cpuSample = sampleCpu().finally(() => { cpuSample = undefined; });
  }
  return cpuSample;
}

async function sampleCpu() {
  const cpus = os.cpus();
  if (!cpus.length) throw new Error('无法读取系统 CPU。');
  const start = getCpuTimes(cpus);
  await delay(250);
  const end = getCpuTimes(os.cpus());
  const elapsed = end.total - start.total;
  const loadPct = elapsed > 0
    ? Math.round(Math.max(0, Math.min(100, (1 - (end.idle - start.idle) / elapsed) * 100)) * 10) / 10
    : null;
  return {
    name: cpus[0].model.trim(), threads: cpus.length, loadPct,
  };
}

const optionalStartupApps = new Map([
  [['dingtalk'], '钉钉'],
  [['qq', 'qqnt'], 'QQ'],
  [['wechat', 'weixin'], '微信'],
  [['onedrive'], 'OneDrive'],
  [['teams', 'ms-teams'], 'Microsoft Teams'],
  [['skype'], 'Skype'],
  [['dropbox'], 'Dropbox'],
  [['steam'], 'Steam'],
  [['discord'], 'Discord'],
  [['spotify'], 'Spotify'],
  [['epicgameslauncher'], 'Epic Games Launcher'],
  [['ubisoftconnect', 'upc'], 'Ubisoft Connect'],
  [['everything'], 'Everything'],
].flatMap(([names, app]) => names.map(name => [name, app])));

function optionalStartupApp({ name, command }) {
  const executable = command.match(/^\s*(?:"([^"]+)"|(.+?\.exe)(?=\s|$))/i);
  const executableName = executable ? path.win32.parse(executable[1] || executable[2]).name.toLowerCase() : '';
  if (executableName === 'msedge' && /^MicrosoftEdgeAutoLaunch_[\da-f]+$/i.test(name)) return 'Microsoft Edge';
  return optionalStartupApps.get(executableName) || optionalStartupApps.get(name.toLowerCase());
}

async function getOptimizationSuggestions() {
  const [procsRes, startupsRes, memRes, cpuRes] = await Promise.allSettled([
    getProcesses(), getStartupItems(), getMemoryInfo(), getCpuInfo(),
  ]);
  const unavailable = [];
  const suggestions = [];
  const memory = memRes.value;
  const cpu = cpuRes.value;
  const memoryThreshold = Math.max(256, Math.min(1024, (memory?.totalMB || 0) * 0.06));
  const cpuThreshold = Math.max(5, Math.min(15, 80 / (cpu?.threads || 1)));

  if (!Number.isFinite(memory?.pct)) {
    unavailable.push('内存使用率');
  } else if (memory.pct >= 75) {
    suggestions.push({
      category: 'memory', name: '系统内存占用较高', severity: memory.pct >= 90 ? 'high' : 'medium',
      reason: `当前已使用 ${memory.pct}%（${(memory.usedMB / 1024).toFixed(1)} / ${(memory.totalMB / 1024).toFixed(1)} GB）。可先保存工作，再关闭暂时不用的应用。`,
    });
  }

  if (!Number.isFinite(cpu?.loadPct)) {
    unavailable.push('CPU 使用率');
  } else if (cpu.loadPct >= 80) {
    suggestions.push({
      category: 'cpu', name: '系统 CPU 占用较高', severity: cpu.loadPct >= 95 ? 'high' : 'medium',
      reason: `本次采样的 CPU 使用率为 ${cpu.loadPct.toFixed(1)}%。如果占用持续偏高，可到「运行进程」查看各进程的 CPU 使用率。`,
    });
  }

  if (procsRes.status === 'fulfilled') {
    const ownName = path.parse(process.execPath).name.toLowerCase();
    if (!procsRes.value.some(item => Number.isFinite(item.cpuPct))) unavailable.push('进程 CPU 用量');
    if (!procsRes.value.some(item => Number.isFinite(item.ramMB))) unavailable.push('进程内存用量');
    for (const item of procsRes.value) {
      if (item.type !== 'user' || item.name.toLowerCase() === ownName) continue;
      const cpuHeavy = Number.isFinite(item.cpuPct) && item.cpuPct >= cpuThreshold;
      const memoryHeavy = Number.isFinite(item.ramMB) && item.ramMB >= memoryThreshold;
      if (!cpuHeavy && !memoryHeavy) continue;
      const high = item.cpuPct >= cpuThreshold * 2 || item.ramMB >= memoryThreshold * 2;
      suggestions.push({
        category: 'process', name: item.name, pid: item.pid, ramMB: item.ramMB, cpuPct: item.cpuPct,
        severity: high ? 'high' : 'medium',
        reason: '此进程本次采样的资源占用较高。若暂时不用对应应用，可保存工作后从应用内退出。',
      });
    }
  } else {
    unavailable.push('运行进程');
  }

  if (startupsRes.status === 'fulfilled') {
    const seenApps = new Set();
    const candidates = startupsRes.value.filter(item => item.canDisable && !item.location.toLowerCase().endsWith('runonce'));
    if (candidates.some(item => item.enabled === null)) unavailable.push('部分启动项状态');
    for (const item of candidates) {
      if (item.enabled !== true) continue;
      const app = optionalStartupApp(item);
      if (!app || seenApps.has(app)) continue;
      seenApps.add(app);
      suggestions.push({
        category: 'startup', name: app, severity: 'low',
        reason: `${item.name} 当前已启用开机自启。若不需要登录后自动启动，可在「开机启动项」中关闭。`,
      });
    }
  } else {
    unavailable.push('开机启动项');
  }

  const order = { high: 0, medium: 1, low: 2 };
  suggestions.sort((a, b) => order[a.severity] - order[b.severity]);
  return { suggestions, unavailable };
}

// ---------------------------------------------------------------------------
// 12. freeMemory
//     Asks the OS to trim working sets of large background processes.
//     Requires the app to run as Administrator for full effect.
// ---------------------------------------------------------------------------
async function freeMemory() {
  const ps = `Get-Process | Where-Object { $_.WorkingSet -gt 50MB } | ForEach-Object { Try { $_.MinWorkingSet = 1024 } Catch {} }; [System.GC]::Collect(); Write-Output 'ok'`;
  try {
    await runPS(ps);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// 13. getSuggestedProcessesToKill
//     Returns running processes matching BLOATWARE_HINTS for one-click cleanup.
// ---------------------------------------------------------------------------
async function getSuggestedProcessesToKill() {
  try {
    const procs = await getProcesses();
    return procs
      .filter((p) => p.type !== 'system' && BLOATWARE_HINTS[p.name])
      .map((p) => ({
        name: p.name, pid: p.pid, ramMB: p.ramMB,
        cpuPct: p.cpuPct, reason: BLOATWARE_HINTS[p.name],
      }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 14. getWindowsServices
//     Returns a curated list of non-essential Windows services and their status.
//     Useful for identifying services that waste RAM/CPU on most machines.
// ---------------------------------------------------------------------------
const UNNECESSARY_SERVICES = {
  DiagTrack:          { displayName: '诊断跟踪服务',         desc: 'Windows遥测收集，不影响使用，可安全禁用',      risk: 'low' },
  WSearch:            { displayName: 'Windows Search',       desc: '文件索引服务，SSD用户可禁用以减少磁盘I/O',    risk: 'low' },
  SysMain:            { displayName: 'SysMain (SuperFetch)', desc: '内存预读缓存，SSD用户建议禁用',               risk: 'low' },
  Fax:                { displayName: '传真',                 desc: '现代PC几乎不需要传真服务',                    risk: 'low' },
  MapsBroker:         { displayName: '已下载的地图管理器',   desc: '离线地图管理，不使用离线地图可禁用',           risk: 'low' },
  RetailDemo:         { displayName: '零售演示服务',         desc: '普通用户无需此演示服务',                      risk: 'low' },
  XblGameSave:        { displayName: 'Xbox 游戏云存档',      desc: '不使用 Xbox 游戏可禁用',                      risk: 'low' },
  XboxNetApiSvc:      { displayName: 'Xbox Live 网络服务',   desc: '不使用 Xbox 可禁用',                          risk: 'low' },
  XblAuthManager:     { displayName: 'Xbox Live 身份验证',   desc: '不使用 Xbox 可禁用',                          risk: 'low' },
  WerSvc:             { displayName: 'Windows 错误报告',     desc: '错误报告服务，可禁用以节省资源',               risk: 'low' },
  TabletInputService: { displayName: '平板电脑输入服务',     desc: '非触摸屏设备可安全禁用',                      risk: 'low' },
  WMPNetworkSvc:      { displayName: 'Windows Media Player 共享', desc: '媒体共享服务，不共享媒体库可禁用',      risk: 'low' },
  RemoteRegistry:     { displayName: '远程注册表',           desc: '允许远程修改注册表，安全起见建议禁用',        risk: 'medium' },
  Spooler:            { displayName: '打印后台处理程序',     desc: '无打印机时可禁用以节省资源',                  risk: 'low' },
};

async function getWindowsServices() {
  const serviceNames = Object.keys(UNNECESSARY_SERVICES);
  const nameList = serviceNames.map(n => `'${n}'`).join(',');
  const ps =
    `$names = @(${nameList}); ` +
    `$names | ForEach-Object { $s = Get-Service -Name $_ -ErrorAction SilentlyContinue; ` +
    `if ($s) { [PSCustomObject]@{ Name=$s.Name; DisplayName=$s.DisplayName; ` +
    `Status=$s.Status.ToString(); StartType=$s.StartType.ToString() } } } | ConvertTo-Json`;
  try {
    const raw = await runPS(ps);
    if (!raw || raw.trim() === 'null' || !raw.trim()) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter(s => s && s.Name)
      .map(s => ({
        name:        s.Name,
        displayName: UNNECESSARY_SERVICES[s.Name]?.displayName || s.DisplayName,
        status:      s.Status,
        startType:   s.StartType,
        desc:        UNNECESSARY_SERVICES[s.Name]?.desc || '',
        risk:        UNNECESSARY_SERVICES[s.Name]?.risk || 'low',
      }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 15. controlService
//     Stop, disable, enable, or start a Windows service.
//     Requires the app to run as Administrator.
// ---------------------------------------------------------------------------
async function controlService(serviceName, action) {
  const safe = psEscape(serviceName);
  let ps;
  if (action === 'stop') {
    ps = `Stop-Service -Name '${safe}' -Force -ErrorAction SilentlyContinue`;
  } else if (action === 'disable') {
    ps = `Set-Service -Name '${safe}' -StartupType Disabled; Stop-Service -Name '${safe}' -Force -ErrorAction SilentlyContinue`;
  } else if (action === 'enable') {
    ps = `Set-Service -Name '${safe}' -StartupType Manual`;
  } else if (action === 'start') {
    ps = `Start-Service -Name '${safe}' -ErrorAction SilentlyContinue`;
  } else {
    return { success: false, error: `Unknown action: ${action}` };
  }
  try {
    await runPS(ps);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------
module.exports = {
  getDiskInfo,
  getProcesses,
  getStartupItems,
  disableStartup,
  killProcess,
  getMemoryInfo,
  getCpuInfo,
  getOptimizationSuggestions,
  freeMemory,
  getSuggestedProcessesToKill,
  getWindowsServices,
  controlService,
};


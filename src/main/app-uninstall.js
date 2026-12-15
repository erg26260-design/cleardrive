'use strict';

const fs = require('node:fs/promises');
const path = require('node:path').win32;
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { getInstalledApps } = require('./registry');
const { discoverMigrationSources } = require('./migration-sources');
const { runWindowsHelper, systemExecutable, windowsRoot } = require('./windows');

const uninstallKey = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const appPathsKey = 'Software\\Microsoft\\Windows\\CurrentVersion\\App Paths';
const inactiveLimit = 8 * 60 * 60 * 1000;
const sessions = new Map();
const running = new Set();
const protectedNames = /^(?:appdata|classes|common files|common7|data|desktop|documents|downloads?|install(?:er)?s?|local|locallow|microsoft|music|onedrive|packages|pictures|program ?data|programs?|public|roaming|settings|shared|system|system32|temp|tmp|users?|videos|windows|wow6432node)$/i;
const dataApps = [
  ['wechat', /^(?:微信|wechat|weixin)$/i, /^(?:tencent|深圳市腾讯|腾讯科技)/i, /^(?:wechat files|xwechat_files)$/i,
    ['Tencent\\WeChat', 'Tencent\\Weixin', 'Tencent\\xwechat']],
  ['qq', /^(?:qq|qqnt|腾讯qq)$/i, /^(?:tencent|深圳市腾讯|腾讯科技)/i, /^tencent files$/i,
    ['Tencent\\QQ', 'Tencent\\QQNT']],
  ['dingtalk', /^(?:钉钉|dingtalk)$/i, /^(?:dingtalk|ding talk|alibaba|钉钉|阿里巴巴)/i, /^dingtalk$/i,
    ['DingTalk', 'Alibaba\\DingTalk']],
  ['vscode', /^(?:microsoft )?visual studio code(?: \(user\))?$/i, /^microsoft\b/i, /^code$/i, ['Code']],
  ['cursor', /^cursor$/i, /^(?:anysphere|cursor)\b/i, /^cursor$/i, ['Cursor']],
  ['trae', /^trae$/i, /^(?:trae|bytedance|字节跳动)/i, /^trae$/i, ['Trae']],
  ['chrome', /^google chrome$/i, /^google\b/i, /^user data$/i, ['Google\\Chrome']],
];

function expand(value) {
  return value.replace(/%([^%]+)%/g, (literal, variable) => process.env[variable] || literal);
}

function localPath(value) {
  const expanded = expand(String(value || '').trim().replace(/^"|"$/g, '')).replace(/\//g, '\\');
  if (!/^[a-z]:\\[^\\]/i.test(expanded) || /[\0\r\n"<>|?*:]/.test(expanded.slice(2))) return null;
  const normalized = path.normalize(expanded).replace(/\\+$/, '');
  if (normalized.length <= 3 || normalized.slice(3).split('\\').some(part => /[ .]$/.test(part))) return null;
  return normalized;
}

function isWithin(candidate, base) {
  if (!candidate || !base) return false;
  const parent = base.replace(/\\+$/, '').toLowerCase();
  const child = candidate.toLowerCase();
  return child === parent || child.startsWith(parent + '\\');
}

function samePath(first, second) {
  return Boolean(first && second && first.toLowerCase() === second.toLowerCase());
}

async function launchSpec(app) {
  const text = expand(app.uninstallString.trim());
  const match = text.match(/^(?:"([^"]+\.exe)"|([a-z]:[\\/][^"\r\n]+?\.exe)|([a-z0-9_.-]+))(?=\s|$)\s*(.*)$/i);
  if (!match) throw new Error('Windows 登记的卸载命令格式无法识别。');
  const executable = match[1] || match[2] || match[3];
  const args = match[4];
  if (/^msiexec(?:\.exe)?$/i.test(executable) || samePath(localPath(executable), systemExecutable('msiexec.exe'))) {
    const product = args.match(/(?:^|\s)\/[ix]\s*"?(\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\})"?(?=\s|$)/i);
    return { path: systemExecutable('msiexec.exe'), args: product ? '/x ' + product[1] : args, product: product?.[1] };
  }
  let file = localPath(executable);
  if (!file && match[3]) {
    const name = /\.exe$/i.test(executable) ? executable : executable + '.exe';
    const candidates = [localPath(app.installLocation), localPath(path.dirname(systemExecutable('reg.exe'))),
      localPath(windowsRoot)].filter(Boolean);
    for (const directory of candidates) {
      const candidate = path.join(directory, name);
      if (await fileExists(candidate)) { file = candidate; break; }
    }
  }
  if (!file) throw new Error('Windows 登记的卸载程序路径无效。');
  return { path: file, args };
}

function displayFile(app) {
  const match = app.displayIcon.match(/^(?:"([^"]+\.exe)"|(.+\.exe))(?:\s*,\s*-?\d+)?$/i);
  return match ? localPath(match[1] || match[2]) : null;
}

async function maintenance(action, fields, timeout = 20000) {
  const encoded = Buffer.from(JSON.stringify({ action, ...fields })).toString('base64');
  return runWindowsHelper('app-maintenance', [encoded], { timeout });
}

function cleanName(value) {
  return typeof value === 'string' && value.length >= 2 && value.length <= 120 &&
    !/[\\/:*?"<>|\u0000-\u001f]/.test(value) && !/^[ .]|[ .]$/.test(value) &&
    !protectedNames.test(value) ? value : null;
}

function productNames(app) {
  const publisher = app.publisher.replace(/[, ]+(?:inc\.?|llc|ltd\.?|limited|corporation|corp\.?|gmbh|co\.,?\s*ltd\.?)$/i, '').trim();
  const vendor = cleanName(publisher);
  const names = new Map();
  const addName = name => {
    if (name && name.toLowerCase() !== publisher.toLowerCase()) names.set(name.toLowerCase(), name);
  };
  addName(cleanName(app.name));
  const productName = app.version ? app.name.replace(/\s+\(?v?[\d.]+(?:\s+(?:x64|x86|64-bit|32-bit))?\)?$/i, '').trim() : app.name;
  const name = cleanName(productName);
  if (name) {
    addName(name);
    if (vendor && name.toLowerCase().startsWith(vendor.toLowerCase() + ' ')) {
      const simple = cleanName(name.slice(vendor.length + 1));
      if (simple) addName(path.join(vendor, simple));
    }
    if (vendor && name.toLowerCase() !== vendor.toLowerCase()) addName(path.join(vendor, name));
  }
  for (const productPath of dataApp(app)?.[4] || []) addName(productPath);
  return [...names.values()];
}

function isAppDirectory(directory, app, names, executable) {
  const profile = localPath(process.env.USERPROFILE);
  const protectedRoots = ['APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
    'CommonProgramFiles', 'CommonProgramFiles(x86)', 'PUBLIC', 'ALLUSERSPROFILE', 'TEMP', 'TMP']
    .map(key => localPath(process.env[key])).filter(Boolean);
  if (!directory || isWithin(directory, localPath(windowsRoot)) || protectedNames.test(path.basename(directory)) ||
      protectedRoots.some(root => isWithin(root, directory)) || isWithin(profile, directory)) return false;

  if (isWithin(directory, profile) && !['APPDATA', 'LOCALAPPDATA']
    .some(key => isWithin(directory, localPath(process.env[key])))) return false;
  const base = path.basename(directory).toLowerCase();
  if (names.some(name => path.basename(name).toLowerCase() === base)) return true;
  const icon = displayFile(app);
  return Boolean(icon && isWithin(icon, directory) && isWithin(executable, directory) &&
    /^(?:uninst|unins\d*\.)/i.test(path.basename(executable)) &&
    samePath(path.dirname(executable), directory) && !samePath(icon, executable));
}

function protectionPaths(apps) {
  return apps.flatMap(app => {
    const install = localPath(app.installLocation);
    const icon = displayFile(app);
    return [install, icon].filter(Boolean);
  });
}

function safeDirectory(directory, blocked) {
  return !blocked.some(item => isWithin(directory, item) || isWithin(item, directory));
}

function dataApp(app) {
  return dataApps.find(([, name, publisher]) => name.test(app.name) && publisher.test(app.publisher));
}

async function discoverAppData(app) {
  const product = dataApp(app);
  if (!product) return null;
  const [key, , , folder] = product;
  const [source] = await discoverMigrationSources({ systemDriveOnly: false, keys: [key] });
  const candidate = localPath(source?.sourcePath);
  // Do not use broad custom locations. Keep only a product-owned directory with the migration data markers.
  if (!candidate || !folder.test(path.basename(candidate)) || isWithin(candidate, localPath(windowsRoot))) return null;
  if (key === 'chrome' && !samePath(path.dirname(candidate),
      localPath(path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome')))) return null;
  return candidate;
}

function registryCandidate(hive, view, key, kind) {
  return { type: 'registry', hive, view, key, kind, path: hive + '\\' + key + (view === 32 ? '（32 位）' : '（64 位）') };
}

function registryViews(key, kind) {
  return [registryCandidate('HKCU', 64, key, kind), ...[64, 32].map(view => registryCandidate('HKLM', view, key, kind))];
}

function residueCandidates(app, spec, installed, appData) {
  const names = productNames(app);
  const otherApps = installed.filter(item => item.id !== app.id);
  const otherNames = new Set(otherApps.flatMap(item => productNames(item)).map(name => name.toLowerCase()));
  const uniqueNames = names.filter(name => !otherNames.has(name.toLowerCase()));
  const blocked = protectionPaths(otherApps);
  const directoryCandidates = new Map();
  const addDirectory = directory => {
    if (directory && safeDirectory(directory, blocked)) directoryCandidates.set(directory.toLowerCase(), { type: 'directory', path: directory });
  };
  const install = localPath(app.installLocation);
  if (isAppDirectory(install, app, uniqueNames, spec.path)) addDirectory(install);
  const inferredInstall = path.dirname(spec.path);
  if (/^(?:uninst|unins\d*\.)/i.test(path.basename(spec.path)) &&
      isAppDirectory(inferredInstall, app, uniqueNames, spec.path)) addDirectory(inferredInstall);
  if (appData && !otherApps.some(item => dataApp(item)?.[0] === dataApp(app)?.[0])) addDirectory(appData);
  for (const root of ['APPDATA', 'LOCALAPPDATA', 'ProgramData'].map(key => localPath(process.env[key])).filter(Boolean)) {
    for (const name of uniqueNames) addDirectory(path.join(root, name));
  }
  const icon = displayFile(app);
  const registry = uniqueNames.flatMap(name => registryViews('Software\\' + name, 'product'));
  const mayShareKnownApp = dataApp(app) && otherApps.some(other => dataApp(app)[0] === dataApp(other)?.[0]);
  if (icon && !mayShareKnownApp && !otherApps.some(other => samePath(displayFile(other), icon))) {
    registry.push(...registryViews(appPathsKey + '\\' + path.basename(icon), 'appPath'));
  }
  for (const item of app.registrations.filter(item => item.hive === 'HKLM' || item.view === 64)) {
    registry.push(registryCandidate(item.hive, item.view, uninstallKey + '\\' + item.subkey, 'uninstall'));
  }
  return [...directoryCandidates.values(), ...registry];
}

function isMissing(error) {
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

async function fileExists(file) {
  try { return (await fs.stat(file)).isFile(); }
  catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function activeRegistrations(app, apps) {
  return apps.filter(item => item.id === app.id || item.registrations.some(current => app.registrations.some(previous =>
    current.hive === previous.hive && current.view === previous.view && current.subkey.toLowerCase() === previous.subkey.toLowerCase())));
}

async function verifyUninstalled(session, apps) {
  const current = activeRegistrations(session.app, apps);
  if (!current.length) return true;
  if (current.some(app => app.id !== session.app.id)) return false;
  // Some uninstallers deliberately leave their Apps & Features entry. Require a verified success code
  // and independent evidence that the installed product is gone before offering that key for cleanup.
  if (session.spec.product) {
    const state = await maintenance('msi-state', { path: session.spec.product });
    return state.unregistered;
  }
  return Boolean(session.iconExisted && !(await fileExists(session.icon)));
}

function registryRequest(candidate) {
  return { path: candidate.key, hive: candidate.hive, view: candidate.view };
}

async function findLeftovers(session, installed) {
  const candidates = residueCandidates(session.app, session.spec, installed, session.appData);
  const leftovers = [];
  let skipped = 0;
  // Bound concurrent native workers to keep discovery responsive on older PCs.
  for (let offset = 0; offset < candidates.length; offset += 8) {
    const batch = candidates.slice(offset, offset + 8);
    await Promise.all(batch.map(async candidate => {
      try {
        if (candidate.type === 'directory') {
          const found = await maintenance('directory-inspect', { path: candidate.path });
          if (!found.exists) return;
          if (!found.safe) { skipped++; return; }
          candidate.fingerprint = found.fingerprint;
        } else {
          const found = await maintenance('registry-inspect', registryRequest(candidate));
          if (!found) return;
          if (candidate.kind === 'appPath' && !samePath(localPath(found.value), session.icon)) return;
          if (candidate.kind === 'uninstall' && (found.name?.trim() !== session.app.name ||
              String(found.publisher ?? '').trim() !== session.app.publisher)) return;
          candidate.fingerprint = found.fingerprint;
        }
        leftovers.push({ ...candidate, id: randomUUID() });
      } catch {
        skipped++;
      }
    }));
  }
  const sorted = leftovers.sort((first, second) => first.type.localeCompare(second.type) || first.path.localeCompare(second.path));
  // A parent directory may be independently identified by both the install and data discovery rules.
  // Keep the parent as a single selection rather than showing entries already covered by it.
  return {
    leftovers: sorted.filter(item => item.type === 'registry' || !sorted.some(parent =>
      parent !== item && parent.type === 'directory' && !samePath(parent.path, item.path) && isWithin(item.path, parent.path))),
    skipped,
  };
}

function freshSession(id, stage) {
  const session = sessions.get(id);
  return session?.stage === stage && Date.now() - session.created < inactiveLimit ? session : null;
}

async function uninstall(id, { pendingId } = {}) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return { success: false, error: '请选择要卸载的软件。' };
  if (running.has(id)) return { success: false, error: '该软件正在处理，请稍后再试。' };
  running.add(id);
  try {
    for (const [key, value] of sessions) {
      if (Date.now() - value.created >= inactiveLimit) sessions.delete(key);
    }
    let session = pendingId ? freshSession(pendingId, 'verify') : null;
    if (pendingId && session?.app.id !== id) return { success: false, error: '该卸载检查已失效。' };
    if (!session) {
      const installed = await getInstalledApps();
      const app = installed.find(item => item.id === id);
      if (!app || app.isSystem || !app.uninstallString || !app.registrations.length) {
        return { success: false, error: '无法确认此软件在 Windows 中的卸载信息。' };
      }
      const spec = await launchSpec(app);
      const icon = displayFile(app);
      const iconExisted = Boolean(icon && !samePath(icon, spec.path) && await fileExists(icon));
      const appData = await discoverAppData(app).catch(() => null);
      const result = await maintenance('uninstall', { path: spec.path, arguments: spec.args }, 0);
      if ([1602, -2147023673, 1223].includes(result.exitCode)) return { success: false, error: '已取消卸载。' };
      if (![0, 1641, 3010].includes(result.exitCode)) {
        return { success: false, error: '卸载程序未能完成（退出代码 ' + result.exitCode + '）。' };
      }
      session = { id: randomUUID(), stage: 'verify', app, spec, icon, iconExisted, appData,
        rebootRequired: result.exitCode === 1641 || result.exitCode === 3010, created: Date.now() };
      sessions.set(session.id, session);
    }

    for (let attempt = 0; attempt < (pendingId ? 1 : 4); attempt++) {
      if (attempt) await delay(1500);
      const installed = await getInstalledApps();
      if (!(await verifyUninstalled(session, installed))) continue;
      const { leftovers, skipped } = await findLeftovers(session, installed);
      session.stage = 'cleanup';
      session.leftovers = leftovers;
      if (!leftovers.length) sessions.delete(session.id);
      const message = skipped ? '另有 ' + skipped + ' 个位置因重定向或无法验证而略过。' : undefined;
      return {
        success: true, cleanupId: leftovers.length ? session.id : undefined, message,
        leftovers: leftovers.map(({ id, type, path }) => ({ id, type, path })),
      };
    }
    return {
      success: false, pending: true, pendingId: session.id,
      message: session.rebootRequired ? '卸载程序要求重启。请按卸载程序提示操作。' :
        'Windows 仍登记此软件。请等待卸载程序完成，再重新检查。',
    };
  } catch (error) {
    return { success: false, error: error.stderr?.trim() || error.message };
  } finally {
    running.delete(id);
  }
}

async function cleanup(cleanupId, ids, { whitelist = [] } = {}) {
  const session = freshSession(cleanupId, 'cleanup');
  if (!session || !Array.isArray(ids) || !ids.length || ids.some(id => !session.leftovers.some(item => item.id === id))) {
    return { success: false, error: '请重新检查并选择要清理的残留。' };
  }
  if (running.has(session.app.id)) return { success: false, error: '该软件正在处理，请稍后再试。' };
  running.add(session.app.id);
  try {
    const installed = await getInstalledApps();
    if (!(await verifyUninstalled(session, installed))) return { success: false, error: '此软件仍在安装状态，无法清理其残留。' };
    const allowed = residueCandidates(session.app, session.spec, installed, session.appData);
    const excluded = Array.isArray(whitelist) ? whitelist.map(entry =>
      typeof entry === 'string' && /^[a-z]:[\\/]$/i.test(entry) ? path.normalize(entry) : localPath(entry)
    ).filter(Boolean) : [];
    const removed = [];
    const failed = [];
    for (const item of session.leftovers.filter(item => ids.includes(item.id))) {
      try {
        if (!allowed.some(candidate => candidate.type === item.type && candidate.path === item.path)) {
          throw new Error('该位置可能已被其他软件使用。');
        }
        if (item.type === 'directory') {
          if (!safeDirectory(item.path, excluded)) throw new Error('目录受白名单保护。');
          await maintenance('directory-delete', { path: item.path, fingerprint: item.fingerprint }, 120000);
        } else {
          await maintenance('registry-delete', { ...registryRequest(item), fingerprint: item.fingerprint });
        }
        removed.push({ type: item.type, path: item.path });
        session.leftovers = session.leftovers.filter(entry => entry !== item);
      } catch (error) {
        failed.push({ type: item.type, path: item.path, error: error.stderr?.trim() || error.message });
      }
    }
    if (!session.leftovers.length) sessions.delete(session.id);
    return { success: failed.length === 0, removed, failed };
  } catch (error) {
    return { success: false, error: error.stderr?.trim() || error.message };
  } finally {
    running.delete(session.app.id);
  }
}

module.exports = { uninstall, cleanup };

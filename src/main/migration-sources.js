'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { runPowerShell } = require('./windows');

async function readWindowsSettings() {
  const script = String.raw`
function Read-Location($keys, $names) {
  foreach ($key in $keys) {
    $values = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
    foreach ($name in $names) {
      if ($values.$name -is [string] -and $values.$name.Trim()) { $values.$name }
    }
  }
}
$session = (Get-Process -Id $PID).SessionId
$profiles = @{}
Get-CimInstance Win32_Process -Filter "SessionId=$session AND (Name='Code.exe' OR Name='Cursor.exe' OR Name='Trae.exe' OR Name='chrome.exe' OR Name='msedge.exe')" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -notmatch '(?:^|\s)--type=' } | ForEach-Object {
    if ($_.CommandLine -match '(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^"\s]+)))') {
      $profiles[$_.Name.ToLowerInvariant()] = $Matches[1] + $Matches[2] + $Matches[3]
    }
  }
[ordered]@{
  documents = [Environment]::GetFolderPath('MyDocuments')
  wechat = @(Read-Location @('HKCU:\Software\Tencent\WeChat', 'HKCU:\Software\WOW6432Node\Tencent\WeChat') @('FileSavePath','DataSavePath'))
  weixin = @(Read-Location @('HKCU:\Software\Tencent\Weixin') @('FileSavePath','DataSavePath','StoragePath'))
  qq = @(Read-Location @('HKCU:\Software\Tencent\QQNT', 'HKCU:\Software\Tencent\QQ\PersonalFolder', 'HKCU:\Software\Tencent\QQ') @('PersonalFolderPath','UserDataSavePath','DataSavePath','FileSavePath','SavePath'))
  dingtalk = @(Read-Location @('HKCU:\Software\DingTalk', 'HKCU:\Software\Alibaba\DingTalk') @('DataDirectory','UserDataPath','StoragePath'))
  profiles = $profiles
} | ConvertTo-Json -Depth 4 -Compress
`;
  try {
    return JSON.parse(await runPowerShell(script, { timeout: 10000 }));
  } catch {
    return {};
  }
}

function settingPath(value, documents) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/^["']|["']$/g, '').replace(/\0+$/, '');
  if (/^(?:MyDocuments?:?|%PERSONAL%)$/i.test(text)) return documents;
  const expanded = text.replace(/%([^%]+)%/g, (match, key) => process.env[key] ?? match);
  if (!/^(?:[a-z]:[\\/]|\\\\[^\\])/i.test(expanded) || /[\r\n\0"<>|?*]/.test(expanded)) return null;
  return path.resolve(expanded);
}

async function readText(file) {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 65536) return '';
    const buffer = await fs.readFile(file);
    if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
    if (buffer[0] === 0xfe && buffer[1] === 0xff) return buffer.subarray(2).swap16().toString('utf16le');
    if (buffer[1] === 0) return buffer.toString('utf16le');
    const utf8 = buffer.toString('utf8');
    return utf8.includes('\ufffd') ? new TextDecoder('gb18030').decode(buffer) : utf8;
  } catch {
    return '';
  }
}

async function readWeChatLocation(configDir, knownName, documents) {
  const entries = await fs.readdir(configDir, { withFileTypes: true }).catch(() => []);
  const configFiles = await Promise.all(entries
    .filter(entry => entry.isFile() && /^(?:[a-f\d]{8}|[a-f\d]{32})\.ini$/i.test(entry.name))
    .map(async entry => ({ name: entry.name, modified: (await fs.stat(path.join(configDir, entry.name)).catch(() => null))?.mtimeMs || 0 })));
  configFiles.sort((a, b) => Number(b.name === knownName) - Number(a.name === knownName) || b.modified - a.modified);
  for (const file of configFiles) {
    const folder = settingPath(await readText(path.join(configDir, file.name)), documents);
    if (folder) return folder;
  }
  return null;
}

async function readDataLocation(configDirs, documents) {
  for (const configDir of configDirs) {
    for (const filename of ['config.json', 'settings.json', 'setting.json', 'config.ini', 'settings.ini']) {
      const text = await readText(path.join(configDir, filename));
      const name = '(?:userData(?:Save)?Path|personalFolderPath|fileSavePath|storagePath|dataDirectory)';
      const json = text.match(new RegExp(`"${name}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`, 'i'));
      const ini = text.match(new RegExp(`^\\s*${name}\\s*=\\s*([^\\r\\n]+)`, 'im'));
      try {
        const folder = settingPath(json ? JSON.parse(json[1]) : ini?.[1], documents);
        if (folder) return folder;
      } catch {}
    }
  }
  return null;
}

async function hasData(dir, matches) {
  if (!dir) return false;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.some(entry => matches.test(entry.name));
}

function dataFolders(base, folderNames) {
  if (!base) return [];
  if (folderNames.some(name => name.toLowerCase() === path.basename(base).toLowerCase())) return [base];
  return folderNames.map(name => path.join(base, name));
}

async function firstData(paths, matches) {
  for (const candidate of paths) {
    if (await hasData(candidate, matches)) return candidate;
  }
  return null;
}

async function discoverMigrationSources({ systemDriveOnly = true, keys } = {}) {
  const settings = await readWindowsSettings();
  const home = os.homedir();
  const documents = settings.documents || path.join(home, 'Documents');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const tencent = path.join(roaming, 'Tencent');
  const dingTalk = path.join(roaming, 'DingTalk');
  const registered = key => (settings[key] || []).map(value => settingPath(value, documents)).find(Boolean);

  const [privateWeixin, privateWeChat, privateQq, privateDingTalk] = await Promise.all([
    readWeChatLocation(path.join(tencent, 'xwechat', 'config'), '51a1fffea11325a1e4104c6b3de47af7.ini', documents),
    readWeChatLocation(path.join(tencent, 'WeChat', 'All Users', 'config'), '3ebffe94.ini', documents),
    readDataLocation([path.join(tencent, 'QQNT'), path.join(tencent, 'QQ')], documents),
    readDataLocation([path.join(dingTalk, 'config'), dingTalk], documents),
  ]);

  const weixinBase = privateWeixin || registered('weixin');
  const wechatBase = privateWeChat || registered('wechat');
  const weixinDirs = dataFolders(weixinBase || documents, ['xwechat_files']);
  const wechatDirs = dataFolders(wechatBase || documents, ['WeChat Files']);
  const chatDirs = weixinBase ? weixinDirs : wechatBase ? wechatDirs : [...weixinDirs, ...wechatDirs];
  const qqBase = privateQq || registered('qq');
  const qqDirs = dataFolders(qqBase || documents, ['Tencent Files']);
  const dingBase = privateDingTalk || registered('dingtalk');

  const profileDir = (processName, fallback) => settingPath(settings.profiles?.[processName], documents) || fallback;
  const profileMarkers = /^(?:User|Preferences|Local State|Local Storage|IndexedDB|workspace)$/i;
  const candidates = [
    // An explicitly configured location takes precedence over default folders.
    ['wechat', '微信聊天数据', '微', chatDirs, /^(?:wxid_.+|all[_ ]users|Applet|Msg|FileStorage|db_storage)$/i],
    ['qq', 'QQ 聊天数据', 'Q', qqBase ? [...qqDirs, qqBase] : qqDirs, /^(?:\d{5,}|All Users|nt_qq|Msg3\.0\.db)$/i],
    ['dingtalk', '钉钉工作数据', '钉', dingBase ? [path.join(dingBase, 'DingTalk'), dingBase] : [dingTalk, path.join(documents, 'DingTalk')], /^(?:\d{5,}(?:_v\d+)?|globalStorage|DBFiles|FileRecv)$/i],
    ['feishu', '飞书本地数据', '飞', [path.join(roaming, 'LarkShell'), path.join(roaming, 'Feishu')], /^(?:sdk_storage|persistent_storage\.db|passport_storage)$/i],
    ['wemeet', '腾讯会议本地数据', '会', [path.join(documents, 'TencentMeeting'), path.join(tencent, 'WeMeet')], /.+/],
    ['vscode', 'Visual Studio Code 用户数据', 'V', [profileDir('code.exe', path.join(roaming, 'Code'))], profileMarkers],
    ['cursor', 'Cursor 用户数据', 'C', [profileDir('cursor.exe', path.join(roaming, 'Cursor'))], profileMarkers],
    ['trae', 'Trae 用户数据', 'T', [profileDir('trae.exe', path.join(roaming, 'Trae'))], profileMarkers],
    ['chrome', 'Google Chrome 用户数据', 'G', [profileDir('chrome.exe', path.join(local, 'Google', 'Chrome', 'User Data'))], /^(?:Local State|Default|Profile \d+)$/i, 'Google Chrome Data'],
    ['edge', 'Microsoft Edge 用户数据', 'E', [profileDir('msedge.exe', path.join(local, 'Microsoft', 'Edge', 'User Data'))], /^(?:Local State|Default|Profile \d+)$/i, 'Microsoft Edge Data'],
    ['postman', 'Postman 本地数据', 'P', [path.join(roaming, 'Postman')], profileMarkers],
    ['dbeaver', 'DBeaver 工作区', 'D', [path.join(roaming, 'DBeaverData')], /^workspace\d+$/i],
    ['tabby', 'Tabby 用户数据', 'T', [path.join(roaming, 'Tabby')], /^config\.yaml$/i],
    ['baidupan', '百度网盘本地数据', '百', [path.join(roaming, 'BaiduNetdisk')], profileMarkers],
  ];

  const systemRoot = path.parse(path.resolve(`${process.env.SystemDrive || 'C:'}\\`)).root.toLowerCase();
  const requested = keys ? candidates.filter(([key]) => keys.includes(key)) : candidates;
  const sources = await Promise.all(requested.map(async ([key, label, icon, paths, markers, targetName]) => {
    const sourcePath = await firstData(paths, markers);
    if (!sourcePath || (systemDriveOnly && path.parse(sourcePath).root.toLowerCase() !== systemRoot)) return null;
    const [stats, physicalPath] = await Promise.all([
      fs.lstat(sourcePath).catch(() => null),
      fs.realpath(sourcePath).catch(() => null),
    ]);
    if (!stats?.isDirectory() || !physicalPath || physicalPath.toLowerCase() !== sourcePath.toLowerCase()) return null;
    return { key, label, icon, sourcePath, targetName: targetName || path.basename(sourcePath) };
  }));
  return sources.filter(Boolean);
}

module.exports = { discoverMigrationSources };

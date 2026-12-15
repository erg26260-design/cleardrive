'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { runWindowsHelper, runWindowsScript, windowsRoot } = require('./windows');

async function queryInventory(command) {
  try {
    return await runWindowsHelper(command);
  } catch {
    return runWindowsScript('windows-inventory.cs', '[ClearDriveWindowsInventory]::Query("' + command + '")');
  }
}

async function getDrives({ includeRemovable = false } = {}) {
  try {
    const drives = await queryInventory('drives');
    return drives.filter(drive => includeRemovable || !drive.removable);
  } catch {
    throw new Error('无法读取本机磁盘列表，请重新打开软件后重试。');
  }
}

function parseInstallDate(raw) {
  if (typeof raw !== 'string' || !/^\d{8}$/.test(raw)) return '';
  return raw.slice(0, 4) + '-' + raw.slice(4, 6) + '-' + raw.slice(6, 8);
}

async function getInstalledApps() {
  let entries;
  try {
    entries = await queryInventory('apps');
  } catch {
    throw new Error('无法读取 Windows 安装的软件列表，请重试。');
  }

  const seen = new Map();
  const apps = [];
  for (const entry of entries) {
    const name = String(entry.DisplayName ?? '').trim();
    const version = String(entry.DisplayVersion ?? '').trim();
    const publisher = String(entry.Publisher ?? '').trim();
    const installLocation = String(entry.InstallLocation ?? '').trim();
    const uninstallString = String(entry.UninstallString ?? '').trim();
    const key = [name, version, publisher, installLocation, uninstallString].join('\0').toLowerCase();
    if (!name) continue;
    const registration = ['HKLM', 'HKCU'].includes(entry.RegistryHive) && [32, 64].includes(entry.RegistryView) &&
      typeof entry.RegistrySubkey === 'string' && entry.RegistrySubkey
      ? { hive: entry.RegistryHive, view: entry.RegistryView, subkey: entry.RegistrySubkey } : null;
    const existingApp = seen.get(key);
    if (existingApp) {
      if (registration) existingApp.registrations.push(registration);
      continue;
    }

    const app = {
      id: createHash('sha256').update(key).digest('hex'),
      name, version, publisher, installLocation, uninstallString,
      displayIcon: String(entry.DisplayIcon ?? '').trim(),
      isMsi: Number(entry.WindowsInstaller) === 1,
      registrations: registration ? [registration] : [],
      installed: parseInstallDate(entry.InstallDate),
      sizeBytes: Math.max(0, Number(entry.EstimatedSize) || 0) * 1024,
      isSystem: Number(entry.SystemComponent) === 1 || Number(entry.NoRemove) === 1 ||
        publisher.toLowerCase().includes('microsoft'),
    };
    seen.set(key, app);
    apps.push(app);
  }
  return apps.sort((a, b) => b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name));
}

async function getLastUsedApps() {
  const prefetch = path.join(windowsRoot, 'Prefetch');
  try {
    const entries = await fs.readdir(prefetch, { withFileTypes: true });
    const files = await Promise.all(entries.filter(entry => entry.isFile() && /\.pf$/i.test(entry.name))
      .map(async entry => {
        const stat = await fs.stat(path.join(prefetch, entry.name)).catch(() => null);
        return stat && {
          processName: entry.name.replace(/(?:-[a-f0-9]{8})?\.pf$/i, ''),
          lastUsed: stat.mtime,
        };
      }));
    return files.filter(Boolean).sort((a, b) => b.lastUsed - a.lastUsed).slice(0, 100);
  } catch {
    return [];
  }
}

module.exports = { getInstalledApps, getLastUsedApps, getDrives };


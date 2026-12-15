'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const project = path.resolve(__dirname, '..');

function buildWindowsHelper(output) {
  const windowsRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const compiler = path.join(windowsRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const sources = [
    'windows-helper.cs', 'windows-inventory.cs', 'disk-scan-windows.cs', 'windows-performance.cs', 'file-inventory-windows.cs',
    'search-windows.cs', 'windows-app-maintenance.cs',
  ]
    .map(name => path.join(project, 'src', 'main', name));
  const duplicatePolicy = path.join(project, 'src', 'main', 'duplicate-scan-policy.json');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  execFileSync(compiler, [
    '/nologo', '/optimize+', '/target:exe', '/platform:x64', '/codepage:65001',
    '/r:System.Web.Extensions.dll', '/out:' + output,
    '/resource:' + duplicatePolicy + ',ClearDrive.DuplicateScanPolicy', ...sources,
  ], { stdio: 'inherit', windowsHide: true });
}

module.exports = ({ electronPlatformName }) => {
  if (electronPlatformName === 'win32') buildWindowsHelper(path.join(project, 'build', 'release', 'cleardrive-windows.exe'));
};

if (require.main === module) buildWindowsHelper(path.join(project, 'build', 'cleardrive-windows.exe'));

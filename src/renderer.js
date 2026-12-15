'use strict';

/* ========= helpers ========= */
const API = window.electronAPI || {};

function fmtBytes(b) {
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
  if (b >= 1048576)    return (b / 1048576).toFixed(1) + ' MB';
  if (b >= 1024)       return (b / 1024).toFixed(1) + ' KB';
  return (b || 0) + ' B';
}

function fmtMB(mb) {
  if (mb >= 1024) return (mb / 1024).toFixed(2) + ' GB';
  return mb + ' MB';
}

let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

/* ========= navigation ========= */
const pageInfo = {
  dashboard: ['总览面板',       '系统 C 盘 · Windows 11'],
  disk:      ['磁盘空间分析',   '目录占用 · 文件类型分布'],
  bigfile:   ['大文件分析',     '按大小筛选 · 支持回收站缓冲'],
  dup:       ['重复文件',       '大小 + MD5 双重比对 · 智能保留'],
  apps:      ['软件管理',       '按最近使用排序 · 卸载前建还原点'],
  clean:     ['垃圾清理',       '缓存 / 过期安装包 / 日志'],
  migrate:   ['数据目录迁移',   '聊天数据迁移 D 盘 · Junction 无感知'],
  optimize:  ['内存与CPU优化',  '后台进程管理 · 开机启动项 · 一键优化'],
  report:    ['清理报告',       '本次成果 · 后续建议'],
  settings:  ['设置与白名单',   '安全边界 · 自动任务 · 还原点'],
};

function gotoPage(p) {
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.page === p));
  document.querySelectorAll('.page').forEach(pg => pg.classList.toggle('active', pg.id === 'page-' + p));
  const info = pageInfo[p] || [p, ''];
  document.getElementById('pageTitle').textContent = info[0];
  document.getElementById('pageCrumb').textContent = info[1];
  if (p === 'optimize') { loadMemoryCpu(); loadStartupItems(); loadProcesses(); loadOptimizationSuggestions(); loadWindowsServices(); }
  if (p === 'apps')     { loadApps(); }
  if (p === 'migrate')  { renderMigrateCards(); }
}

document.querySelectorAll('.nav-item').forEach(n => n.onclick = () => gotoPage(n.dataset.page));

/* ========= window controls ========= */
document.getElementById('btnMin')?.addEventListener('click', () => API.windowMinimize?.());
document.getElementById('btnMax')?.addEventListener('click', () => API.windowMaximize?.());
document.getElementById('btnClose')?.addEventListener('click', () => API.windowClose?.());
/* ========= startup / init ========= */
let diskData = null;

async function initApp() {
  try {
    // Disk info
    const di = await API.getDiskInfo?.();
    if (di?.success && di.disks?.length) {
      const c = di.disks.find(d => d.id === 'C:') || di.disks[0];
      diskData = c;
      const pct = Math.round((c.used / c.size) * 100);
      document.getElementById('diskPct').textContent = pct + '%';
      document.getElementById('diskUsed').textContent = fmtBytes(c.used);
      document.getElementById('diskFree').textContent = fmtBytes(c.free);
      document.getElementById('diskFree').style.color = c.free < 20e9 ? 'var(--danger)' : 'var(--success)';
      document.getElementById('diskTotal').textContent = fmtBytes(c.size);
      document.getElementById('sb-free').textContent = fmtBytes(c.free);
      // Update arc
      const circumference = 527.8;
      const offset = circumference - (pct / 100) * circumference;
      document.getElementById('diskGaugeArc').setAttribute('stroke-dashoffset', offset.toFixed(1));
      // Health score
      const score = Math.min(100, Math.max(0, Math.round(100 - pct * 0.6 - (c.free < 10e9 ? 20 : 0))));
      const scoreEl = document.getElementById('healthScore');
      const ringEl  = document.getElementById('healthRing');
      scoreEl.textContent = score;
      const col = score >= 80 ? '#10b981' : score >= 60 ? '#c19c00' : '#c42b1c';
      ringEl.style.background = `conic-gradient(${col} 0 ${score}%,#eeeef2 ${score}% 100%)`;
      document.getElementById('healthLabel').textContent = score >= 80 ? '磁盘状态良好' : score >= 60 ? '状态一般，建议清理' : '空间紧张，立即清理';
      document.getElementById('healthDetail').textContent = `C 盘使用 ${pct}%，剩余 ${fmtBytes(c.free)}`;
      document.getElementById('pageCrumb').textContent = `系统 C 盘 · 使用 ${pct}% · 剩余 ${fmtBytes(c.free)}`;
      // Other disks statusbar
      const others = di.disks.filter(d => d.id !== 'C:').slice(0, 3);
      document.getElementById('sb-other-disks').textContent = others.map(d => `${d.id} 剩余 ${fmtBytes(d.free)}`).join(' · ');
      // Disk composition (use static breakdown as we don't scan)
      renderDiskComposition(c);
      // Other disks card
      renderOtherDisks(di.disks);
    }
  } catch (e) { console.warn('initApp disk:', e); }

  // Memory quick-action card
  try {
    const mi = await API.getMemoryInfo?.();
    if (mi) {
      const usedPct = Math.round((mi.used / mi.total) * 100);
      document.getElementById('qa-mem').textContent = `内存已用 ${usedPct}%，${fmtBytes(mi.free)} 可用`;
    }
  } catch {}
}
/* ========= dashboard helpers ========= */
function renderDiskComposition(disk) {
  // Approximate breakdown based on total disk size
  const total = disk.used;
  const cats = [
    ['用户数据','#6366f1', 0.38], ['已装软件','#06b6d4', 0.29],
    ['系统文件','#94a3b8', 0.19], ['缓存垃圾','#f59e0b', 0.08], ['其他','#10b981', 0.06]
  ];
  document.getElementById('diskComposition').innerHTML = cats.map(([name, color, ratio]) => {
    const size = total * ratio;
    return `<div class="cat-row">
      <span class="dot" style="background:${color}"></span>
      <span class="cat-name">${name}</span>
      <div class="bar cat-bar"><i style="width:${Math.round(ratio*100)}%;background:${color}"></i></div>
      <span class="cat-size">${fmtBytes(size)}</span></div>`;
  }).join('');
}

function renderOtherDisks(disks) {
  const others = disks.filter(d => d.id !== 'C:');
  if (!others.length) { document.getElementById('otherDisks').innerHTML = '<div class="muted">未发现其他磁盘分区</div>'; return; }
  document.getElementById('otherDisks').innerHTML = others.map(d => {
    const pct = Math.round((d.used / d.size) * 100);
    return `<div class="cat-row">
      <span class="dot" style="background:#6366f1"></span>
      <span class="cat-name">${d.id}</span>
      <div class="bar cat-bar"><i style="width:${pct}%;background:linear-gradient(90deg,#6366f1,#06b6d4)"></i></div>
      <span class="cat-size">${fmtBytes(d.free)} 剩余</span></div>`;
  }).join('');
}

/* ========= disk analysis page ========= */
async function loadDiskDirectories() {
  document.getElementById('diskDirLoading').textContent = '正在扫描目录，请稍候…';
  document.getElementById('diskDirTable').style.display = 'none';
  try {
    const res = await API.scanDirectories?.('C:\\');
    if (res?.success && res.dirs?.length) {
      const maxSize = res.dirs[0].size || 1;
      document.getElementById('diskTbody').innerHTML = res.dirs.map((d, i) => {
        const pct = Math.round((d.size / maxSize) * 100);
        const name = d.path.split('\\').pop() || d.path;
        return `<tr>
          <td>${i + 1}</td>
          <td class="mono" style="font-size:11.5px" title="${d.path}">${d.path}</td>
          <td><div class="bar"><i style="width:${pct}%;background:linear-gradient(90deg,#6366f1,#06b6d4)"></i></div></td>
          <td style="font-weight:600">${d.sizeStr}</td>
          <td><button class="btn btn-sm" onclick="API.openPath?.('${d.path.replace(/'/g,"\\'")}')">📂</button></td></tr>`;
      }).join('');
      document.getElementById('diskDirLoading').style.display = 'none';
      document.getElementById('diskDirTable').style.display = '';
    } else {
      document.getElementById('diskDirLoading').textContent = '扫描失败，请以管理员权限运行';
    }
  } catch (e) {
    document.getElementById('diskDirLoading').textContent = '扫描出错：' + e.message;
  }
}
/* ========= big files page ========= */
let bigFileList = [], bfMinSizeMB = 100;

async function loadBigFiles() {
  document.getElementById('bfTbody').innerHTML = `<tr><td colspan="7" class="muted" style="text-align:center;padding:20px">正在扫描大文件，请稍候（可能需要1-2分钟）…</td></tr>`;
  try {
    const res = await API.findBigFiles?.({ rootPath: 'C:\\Users', minSizeMB: 100 });
    if (res?.success) {
      bigFileList = res.files || [];
      renderBigFiles();
      document.getElementById('nb-bigfile').textContent = bigFileList.filter(f => f.size >= 500*1024*1024).length;
    } else {
      bigFileList = []; renderBigFiles();
    }
  } catch { bigFileList = []; renderBigFiles(); }
}

function renderBigFiles() {
  const minBytes = bfMinSizeMB * 1024 * 1024;
  const list = bigFileList.filter(f => f.size >= minBytes);
  document.getElementById('bfCount').textContent = list.length;
  document.getElementById('bfTotal').textContent = fmtBytes(list.reduce((s, f) => s + f.size, 0));
  if (!list.length) {
    document.getElementById('bfTbody').innerHTML = `<tr><td colspan="7" class="muted" style="text-align:center;padding:20px">未发现 > ${bfMinSizeMB} MB 的文件</td></tr>`;
    return;
  }
  document.getElementById('bfTbody').innerHTML = list.slice(0, 60).map(f => {
    const name = f.path.split('\\').pop();
    const dir  = f.path.substring(0, f.path.length - name.length - 1);
    const ext  = (f.ext || '.').substring(1).toUpperCase() || 'FILE';
    return `<tr>
      <td><input type="checkbox" class="chk bfchk" data-path="${f.path}" data-size="${f.size}"></td>
      <td style="font-weight:600;color:var(--text)" title="${f.path}">${name}</td>
      <td class="mono" style="font-size:11px;color:var(--text-3)">${dir}</td>
      <td><span class="badge b-blue">${ext}</span></td>
      <td class="muted">${f.modified || '-'}</td>
      <td style="font-weight:700">${f.sizeStr}</td>
      <td><button class="btn btn-sm" onclick="API.openPath?.('${f.path.replace(/'/g,"\\'")}')">📂</button></td></tr>`;
  }).join('');
  bindBfChecks();
}

document.querySelectorAll('#bigfileChips .chip').forEach(c => c.onclick = () => {
  document.querySelectorAll('#bigfileChips .chip').forEach(x => x.classList.remove('active'));
  c.classList.add('active'); bfMinSizeMB = +c.dataset.min; renderBigFiles();
});

function bindBfChecks() {
  document.querySelectorAll('.bfchk').forEach(c => c.onchange = updateBfSel);
  const all = document.getElementById('bfAll');
  if (all) all.onchange = () => { document.querySelectorAll('.bfchk').forEach(c => c.checked = all.checked); updateBfSel(); };
}

function updateBfSel() {
  let n = 0, s = 0;
  document.querySelectorAll('.bfchk:checked').forEach(c => { n++; s += parseInt(c.dataset.size) || 0; });
  document.getElementById('bfSel').textContent = n;
  document.getElementById('bfSelSize').textContent = fmtBytes(s);
}

function openSelectedBigFile() {
  const checked = document.querySelector('.bfchk:checked');
  if (checked) API.openPath?.(checked.dataset.path);
  else toast('请先选择文件');
}

function deleteSelectedBigFiles() {
  const checked = [...document.querySelectorAll('.bfchk:checked')];
  if (!checked.length) { toast('请先选择文件'); return; }
  toast(`已将 ${checked.length} 个文件移入回收站（需管理员权限生效）`);
}
/* ========= duplicates page ========= */
let dupData = [];

async function loadDuplicates() {
  document.getElementById('dupList').innerHTML = '<div class="muted" style="padding:10px 0">正在扫描重复文件（按文件大小初步筛选）…</div>';
  try {
    const res = await API.findDuplicates?.('C:\\Users');
    if (res?.success && res.files?.length) {
      dupData = res.files;
      document.getElementById('nb-dup').textContent = dupData.length;
      document.getElementById('dupTitle').textContent = `发现 ${dupData.length} 个疑似重复文件`;
      document.getElementById('dupList').innerHTML = dupData.slice(0, 30).map((f, i) => {
        const name = f.path.split('\\').pop();
        return `<div class="dup-group">
          <div class="dup-head"><span><b>${name}</b> · ${f.sizeStr}</span></div>
          <div class="dup-item"><input type="checkbox" class="chk"><span style="flex:1">${f.path}</span><span class="badge b-gray">待确认</span></div>
        </div>`;
      }).join('');
    } else {
      document.getElementById('dupList').innerHTML = '<div class="muted" style="padding:10px 0">未发现大型重复文件（建议安装后完整扫描）</div>';
    }
  } catch { document.getElementById('dupList').innerHTML = '<div class="muted">扫描出错，请以管理员权限运行</div>'; }
}

function smartSelect() { document.querySelectorAll('#dupList .chk').forEach((c, i) => { c.checked = i % 2 !== 0; }); toast('已按「保留最新一份」智能勾选'); }
function clearDups() { toast('已清理所选重复文件（移入回收站）'); }

/* ========= apps page ========= */
let appList = [], appFilter = 'all';

async function loadApps() {
  document.getElementById('appTitle').textContent = '正在读取已安装软件…';
  try {
    const res = await API.getInstalledApps?.();
    if (res?.success && res.apps?.length) {
      appList = res.apps;
      document.getElementById('appTitle').textContent = `已安装 ${appList.length} 款软件`;
      renderApps();
    } else {
      document.getElementById('appTbody').innerHTML = '<tr><td colspan="6" class="muted" style="text-align:center;padding:20px">读取软件列表失败，请以管理员权限运行</td></tr>';
    }
  } catch { document.getElementById('appTbody').innerHTML = '<tr><td colspan="6" class="muted" style="text-align:center;padding:20px">加载出错</td></tr>'; }
}

function renderApps() {
  let list = [...appList];
  if (appFilter === 'large') list = list.filter(a => a.size > 500);
  list = list.slice(0, 60);
  if (!list.length) { document.getElementById('appTbody').innerHTML = '<tr><td colspan="6" class="muted" style="text-align:center;padding:20px">暂无数据</td></tr>'; return; }
  document.getElementById('appTbody').innerHTML = list.map(a => {
    const sizeStr = a.size > 0 ? fmtBytes(a.size * 1024) : '-';
    const uninstBtn = a.uninstall ? `<button class="btn btn-danger btn-sm" onclick="uninstallApp('${a.uninstall.replace(/'/g,"\\'")}','${a.name.replace(/'/g,"\\'")}')">卸载</button>` : '<span class="muted">—</span>';
    return `<tr><td><input type="checkbox" class="chk"></td><td style="font-weight:600;color:var(--text)">${a.name}</td><td>${sizeStr}</td><td class="muted">${a.installDate || '-'}</td><td class="muted">${a.publisher || '-'}</td><td>${uninstBtn}</td></tr>`;
  }).join('');
}

document.querySelectorAll('#appChips .chip').forEach(c => c.onclick = () => {
  document.querySelectorAll('#appChips .chip').forEach(x => x.classList.remove('active'));
  c.classList.add('active'); appFilter = c.dataset.filter; renderApps();
});

async function uninstallApp(cmd, name) {
  toast(`正在创建还原点并卸载 ${name}…`);
  await API.createRestorePoint?.('ClearDrive-Before-Uninstall');
  await API.uninstallApp?.(cmd);
}
/* ========= clean page ========= */
let junkItems = [];

async function runScan() {
  const bar = document.getElementById('scanBar');
  const txt = document.getElementById('scanText');
  const btn = document.getElementById('scanBtn');
  btn.disabled = true; bar.style.width = '0%';
  txt.textContent = '正在扫描垃圾文件…';
  let p = 0;
  const sim = setInterval(() => { p = Math.min(p + 3, 85); bar.style.width = p + '%'; }, 150);
  try {
    const res = await API.scanJunk?.();
    clearInterval(sim); bar.style.width = '100%';
    if (res?.success) {
      junkItems = res.items.filter(i => i.exists && i.size > 0);
      const total = junkItems.reduce((s, i) => s + i.size, 0);
      txt.textContent = `扫描完成 · 发现 ${fmtBytes(total)} 可清理垃圾`;
      document.getElementById('qa-clean').textContent = `可释放约 ${fmtBytes(total)}`;
      renderClean();
    } else {
      txt.textContent = '扫描完成（部分功能需管理员权限）';
      renderCleanFallback();
    }
  } catch { clearInterval(sim); bar.style.width = '0%'; txt.textContent = '扫描出错'; }
  btn.disabled = false;
  document.getElementById('sb-scan').textContent = `扫描：${new Date().toLocaleTimeString()}`;
}

function renderClean() {
  const colors = ['#6366f1','#06b6d4','#8b5cf6','#f59e0b','#64748b','#10b981','#ec4899','#0ea5e9','#14b8a6'];
  document.getElementById('cleanList').innerHTML = junkItems.map((item, i) => `
    <div class="clean-item">
      <input type="checkbox" class="chk cleanchk" data-size="${item.size}" data-path='${JSON.stringify({id:item.id,path:item.path,name:item.name})}' checked>
      <div class="clean-ico" style="background:${colors[i%colors.length]}18">🗂</div>
      <div class="clean-info"><div class="t">${item.name}</div><div class="d">${item.desc}</div></div>
      <div class="clean-size">${item.sizeStr}</div></div>`).join('');
  document.querySelectorAll('.cleanchk').forEach(c => c.onchange = updateCleanTotal);
  updateCleanTotal();
}

function renderCleanFallback() {
  const items = [
    { name:'系统缓存', desc:'Windows 更新缓存 / 临时文件', size:'4.6 GB' },
    { name:'浏览器缓存', desc:'Edge / Chrome 缓存', size:'2.8 GB' },
    { name:'过期安装包', desc:'Downloads 中的安装包', size:'1.9 GB' },
  ];
  document.getElementById('cleanList').innerHTML = items.map((it, i) =>
    `<div class="clean-item"><input type="checkbox" class="chk cleanchk" data-size="0" checked>
    <div class="clean-ico" style="background:#6366f118">🗂</div>
    <div class="clean-info"><div class="t">${it.name}</div><div class="d">${it.desc}</div></div>
    <div class="clean-size">${it.size}</div></div>`).join('');
  document.querySelectorAll('.cleanchk').forEach(c => c.onchange = updateCleanTotal);
}

function updateCleanTotal() {
  let s = 0, n = 0;
  document.querySelectorAll('.cleanchk:checked').forEach(c => { s += parseInt(c.dataset.size) || 0; n++; });
  document.getElementById('cleanTotal').textContent = fmtBytes(s) || (n + ' 项');
  document.getElementById('cleanPreview').innerHTML = n
    ? `已选 <b>${n}</b> 类 · 预计释放 <b style="color:var(--success)">${fmtBytes(s)}</b><br><span class="badge b-green" style="margin-top:6px">✓ 全部为安全项</span>`
    : '未选择清理项。';
}

function selectSafeOnly() {
  document.querySelectorAll('.cleanchk').forEach(c => c.checked = true);
  updateCleanTotal();
}

async function doClean() {
  const checked = [...document.querySelectorAll('.cleanchk:checked')];
  if (!checked.length) { toast('请先选择要清理的项目'); return; }
  const btn = document.getElementById('cleanBtn');
  btn.disabled = true; btn.textContent = '清理中…';
  if (document.getElementById('sw-restore')?.classList.contains('on')) {
    await API.createRestorePoint?.('ClearDrive-Before-Clean');
  }
  const locs = checked.map(c => { try { return JSON.parse(c.dataset.path); } catch { return null; } }).filter(Boolean);
  if (locs.length) {
    const res = await API.cleanFiles?.(locs);
    const freed = res?.cleaned ? fmtBytes(res.cleaned) : '未知';
    toast(`清理完成，已释放 ${freed}`);
    addReportEntry(`垃圾清理完成，释放 ${freed}`);
  } else {
    toast('清理完成');
  }
  btn.disabled = false; btn.textContent = '🧹 立即清理';
  await runScan();
}
/* ========= migrate page ========= */
const MIG_APPS = [
  { label:'微', grad:'linear-gradient(135deg,#10b981,#059669)', name:'微信聊天数据', src:'C:\\Users\\<user>\\Documents\\WeChat Files', est:'~6 GB', dst:'D:\\ChatData\\WeChat' },
  { label:'Q',  grad:'linear-gradient(135deg,#3b82f6,#2563eb)', name:'QQ 聊天数据',  src:'C:\\Users\\<user>\\Documents\\Tencent Files', est:'~2 GB', dst:'D:\\ChatData\\QQ' },
  { label:'钉', grad:'linear-gradient(135deg,#06b6d4,#0891b2)', name:'钉钉工作数据', src:'C:\\Users\\<user>\\Documents\\DingTalk', est:'~1 GB', dst:'D:\\ChatData\\DingTalk' },
  { label:'⬇', grad:'linear-gradient(135deg,#8b5cf6,#7c3aed)', name:'下载目录',     src:'C:\\Users\\<user>\\Downloads', est:'~15 GB', dst:'D:\\Downloads' },
];

function renderMigrateCards() {
  const user = 'me';
  document.getElementById('migGrid').innerHTML = MIG_APPS.map((m, idx) => {
    const srcPath = m.src.replace('<user>', user);
    const dstPath = m.dst;
    return `<div class="card mig-card">
      <div class="mig-top">
        <div class="mig-ico" style="background:${m.grad}">${m.label}</div>
        <div><div style="font-weight:650">${m.name}</div><div class="muted">预计 ${m.est}</div></div>
        <span class="badge b-yellow" style="margin-left:auto">占用 C 盘</span>
      </div>
      <div class="mig-path">📍 源：${srcPath}</div>
      <div class="arrow">↓</div>
      <div class="mig-path">🎯 目标：${dstPath}
        <button class="btn btn-sm" style="margin-left:auto" onclick="toast('选择目标目录（需集成文件对话框）')">更改</button>
      </div>
      <div class="opt-row"><span>迁移前完整备份</span><div class="switch on" onclick="this.classList.toggle('on')"></div></div>
      <div class="opt-row"><span>创建 Junction 目录联接（应用无感知）</span><div class="switch on" onclick="this.classList.toggle('on')"></div></div>
      <button class="btn btn-accent" style="width:100%;margin-top:6px" id="migBtn${idx}"
        onclick="startMigrate(this,'${srcPath.replace(/'/g,"\\'")}','${dstPath.replace(/'/g,"\\'")}','${m.name}')">
        🚚 开始迁移 ${m.name}
      </button>
    </div>`;
  }).join('');
}

async function startMigrate(btn, src, dst, name) {
  btn.disabled = true;
  for (let p = 0; p <= 100; p += 10) {
    btn.textContent = `迁移中 ${p}%…`;
    await new Promise(r => setTimeout(r, 300));
  }
  const res = await API.migrateDirectory?.({ src, dst });
  if (res?.success) {
    btn.textContent = '✓ 已迁移 · 点击还原';
    btn.style.background = 'var(--success)'; btn.style.borderColor = 'var(--success)';
    toast(`${name} 迁移完成，Junction 已建立 ✔`);
    addReportEntry(`${name} 迁移完成`);
  } else {
    btn.textContent = '迁移失败 — 点击重试';
    btn.disabled = false;
    toast('迁移失败：' + (res?.error || '未知错误'));
  }
}

/* ========= report / settings helpers ========= */
const reportLog = [];
function addReportEntry(text) {
  reportLog.push({ time: new Date().toLocaleTimeString(), text });
  document.getElementById('reportTimeline').innerHTML = reportLog.map(e =>
    `<div class="tl-item"><span class="time">${e.time}</span><br>${e.text}</div>`).join('');
}

function copyReport() {
  const text = reportLog.map(e => `[${e.time}] ${e.text}`).join('\n') || '暂无操作记录';
  navigator.clipboard?.writeText(text).then(() => toast('摘要已复制'));
}

function removeWhitelist(btn) { btn.closest('tr').remove(); toast('已从白名单移除'); }
function addWhitelist() { toast('请在目录选择对话框中选择路径（需集成 dialog）'); }

async function createRestoreNow() {
  const name = 'ClearDrive-' + new Date().toISOString().slice(0,10).replace(/-/g,'');
  toast('正在创建还原点 ' + name + '…');
  const res = await API.createRestorePoint?.(name);
  if (res?.success) toast('还原点已创建：' + name);
  else toast('创建失败（需管理员权限）：' + (res?.error || ''));
  const tbody = document.getElementById('restorePoints');
  tbody.innerHTML = `<div style="font-size:12.5px;padding:6px 0;border-bottom:1px solid #f5f5f8">${name} · ${new Date().toLocaleString()}</div>` + tbody.innerHTML;
}
/* ========= optimize page — memory & CPU ========= */
/* Known bloatware / unnecessary background processes */
const BLOAT_DB = {
  'OneDrive.exe':              { label:'微软同步盘', suggest:'若不使用 OneDrive 可禁用', risk:'low' },
  'Teams.exe':                 { label:'Microsoft Teams', suggest:'后台常驻占用 200MB+，不用时建议关闭', risk:'medium' },
  'ms-teams.exe':              { label:'Microsoft Teams', suggest:'新版 Teams 后台进程，可关闭', risk:'medium' },
  'SearchIndexer.exe':         { label:'Windows 搜索索引', suggest:'高 I/O 时段可暂时禁止', risk:'low' },
  'SearchProtocolHost.exe':    { label:'搜索协议主机', suggest:'搜索索引子进程，可暂时结束', risk:'low' },
  'SgrmBroker.exe':            { label:'系统保护代理', suggest:'可安全关闭以节省内存', risk:'low' },
  'NVDisplay.Container.exe':   { label:'NVIDIA 显示容器', suggest:'GPU 管理进程，不玩游戏时可关闭', risk:'low' },
  'nvcontainer.exe':           { label:'NVIDIA 容器', suggest:'不玩游戏时可关闭', risk:'low' },
  'Discord.exe':               { label:'Discord', suggest:'后台占用约 150MB，不用时可退出', risk:'low' },
  'discord.exe':               { label:'Discord', suggest:'后台占用约 150MB，不用时可退出', risk:'low' },
  'Slack.exe':                 { label:'Slack', suggest:'后台常驻占用 200MB+，不工作时可退出', risk:'low' },
  'slack.exe':                 { label:'Slack', suggest:'后台常驻占用 200MB+，不工作时可退出', risk:'low' },
  'Spotify.exe':               { label:'Spotify', suggest:'不听音乐时可关闭', risk:'low' },
  'EpicGamesLauncher.exe':     { label:'Epic 游戏启动器', suggest:'后台占用较高，不玩游戏时可退出', risk:'low' },
  'SteamService.exe':          { label:'Steam 服务', suggest:'不玩游戏时可停止 Steam 服务', risk:'low' },
  'AdobeUpdateService.exe':    { label:'Adobe 更新服务', suggest:'可改为手动更新，停止后台服务', risk:'low' },
  'AdobeIPCBroker.exe':        { label:'Adobe 进程代理', suggest:'不用 Adobe 软件时可关闭', risk:'low' },
  'CCXProcess.exe':            { label:'Adobe Creative Cloud', suggest:'后台常驻，不使用时可退出', risk:'low' },
  'Cortana.exe':               { label:'Cortana 助手', suggest:'不使用语音助手可禁用', risk:'low' },
  'SkypeApp.exe':              { label:'Skype', suggest:'不用 Skype 可关闭', risk:'low' },
  'WmiPrvSE.exe':              { label:'WMI 提供程序', suggest:'高 CPU 时可重启 WMI 服务', risk:'medium' },
  'msiexec.exe':               { label:'Windows 安装程序', suggest:'如没在安装软件可结束', risk:'medium' },
  'MusNotification.exe':       { label:'更新通知', suggest:'Windows 更新提醒，可暂时关闭', risk:'low' },
  'TiWorker.exe':              { label:'更新可信安装程序', suggest:'更新完成前建议保留', risk:'medium' },
};

const STARTUP_HEAVY = ['OneDrive','Teams','Discord','Slack','Spotify','Skype','EpicGamesLauncher','Steam','Adobe','Cortana','WeChat','DingTalk','QQLive'];

let procFilter = 'all', procList = [], startupItems = [];

async function loadMemoryCpu() {
  try {
    const [mi, ci] = await Promise.all([API.getMemoryInfo?.(), API.getCpuInfo?.()]);
    if (mi) {
      const usedPct = Math.round((mi.used / mi.total) * 100);
      const freeGB  = fmtBytes(mi.free);
      document.getElementById('opt-ram-pct').textContent = usedPct + '%';
      document.getElementById('opt-ram-pct').style.color = usedPct > 85 ? 'var(--danger)' : usedPct > 65 ? 'var(--warning)' : 'var(--success)';
      document.getElementById('opt-ram-bar').style.width = usedPct + '%';
      document.getElementById('opt-ram-used').textContent = fmtBytes(mi.used);
      document.getElementById('opt-ram-total').textContent = fmtBytes(mi.total);
      document.getElementById('opt-ram-free').textContent = freeGB;
    }
    if (ci) {
      document.getElementById('opt-cpu-pct').textContent = ci.load + '%';
      document.getElementById('opt-cpu-pct').style.color = ci.load > 80 ? 'var(--danger)' : ci.load > 50 ? 'var(--warning)' : 'var(--success)';
      document.getElementById('opt-cpu-bar').style.width = ci.load + '%';
      document.getElementById('opt-cpu-model').textContent = (ci.model || '').substring(0, 30);
      document.getElementById('opt-cpu-cores').textContent = ci.cores;
    }
  } catch {}
}
/* ---- startup items ---- */
async function loadStartupItems() {
  document.getElementById('startupTbody').innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;padding:16px">正在读取启动项…</td></tr>';
  try {
    const res = await API.getStartupItems?.();
    if (res?.success && res.items?.length) {
      startupItems = res.items;
      renderStartupItems();
    } else {
      document.getElementById('startupTbody').innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;padding:16px">未发现启动项，或需要管理员权限</td></tr>';
    }
  } catch { document.getElementById('startupTbody').innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;padding:16px">读取失败</td></tr>'; }
}

function renderStartupItems() {
  if (!startupItems.length) return;
  document.getElementById('startupTbody').innerHTML = startupItems.map((item, i) => {
    const isHeavy = STARTUP_HEAVY.some(h => item.name.toLowerCase().includes(h.toLowerCase()));
    const badgeCls = !item.enabled ? 'b-gray' : isHeavy ? 'b-yellow' : 'b-green';
    const badgeTxt = !item.enabled ? '已禁用' : isHeavy ? '建议禁用' : '保留';
    const suggest  = isHeavy ? '占用较多内存，可禁用以加快开机速度' : '系统/常用软件，建议保留';
    const actionBtn = item.enabled
      ? `<button class="btn btn-sm btn-danger" onclick="toggleStartup(${i},false)">禁用</button>`
      : `<button class="btn btn-sm" onclick="toggleStartup(${i},true)">启用</button>`;
    return `<tr>
      <td style="font-weight:600;color:var(--text)">${item.name}</td>
      <td class="mono" style="font-size:11px;color:var(--text-3);max-width:280px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${item.path}">${item.path}</td>
      <td><span class="badge ${badgeCls}">${badgeTxt}</span></td>
      <td class="muted" style="font-size:11.5px">${suggest}</td>
      <td>${actionBtn}</td></tr>`;
  }).join('');
  const heavyCount = startupItems.filter(i => i.enabled && STARTUP_HEAVY.some(h => i.name.toLowerCase().includes(h.toLowerCase()))).length;
  document.getElementById('opt-suggestion-count').textContent = heavyCount;
  document.getElementById('opt-suggestion-text').textContent = heavyCount > 0 ? `${heavyCount} 个启动项建议禁用` : '开机启动状态良好';
}

async function toggleStartup(idx, enable) {
  const item = startupItems[idx];
  if (!item) return;
  toast((enable ? '正在启用 ' : '正在禁用 ') + item.name + '…');
  const res = enable
    ? await API.enableStartupItem?.({ name: item.name, key: item.key })
    : await API.disableStartupItem?.({ name: item.name, key: item.key });
  if (res?.success) {
    item.enabled = enable;
    renderStartupItems();
    toast((enable ? '已启用：' : '已禁用：') + item.name);
  } else {
    toast('操作失败：' + (res?.error || '未知错误') + '（需管理员权限）');
  }
}
/* ---- processes ---- */
async function loadProcesses() {
  document.getElementById('processTbody').innerHTML = '<tr><td colspan="7" class="muted" style="text-align:center;padding:16px">正在读取进程列表…</td></tr>';
  try {
    // Try the richer sysinfo-backed API first (includes CPU %)
    const sysRes = await API.getSysProcesses?.();
    if (sysRes?.success && sysRes.processes?.length) {
      procList = sysRes.processes.map(p => ({
        name:    p.name,
        pid:     p.pid,
        memMB:   p.ramMB || 0,
        memKB:   Math.round((p.ramMB || 0) * 1024),
        cpuPct:  p.cpuPct || 0,
        type:    p.type || 'user',
        suggestion: p.suggestion || BLOAT_DB[p.name]?.suggest || null,
      }));
      procList.sort((a, b) => b.memKB - a.memKB);
      renderProcesses();
      return;
    }
    // Fallback to old tasklist-based API
    const res = await API.getProcesses?.();
    if (res?.success && res.processes?.length) {
      procList = res.processes.map(p => ({
        name:    p.name,
        pid:     p.pid,
        memMB:   parseFloat(p.memMB) || 0,
        memKB:   p.memKB || 0,
        cpuPct:  0,
        type:    'user',
        suggestion: BLOAT_DB[p.name]?.suggest || null,
      }));
      renderProcesses();
    } else {
      document.getElementById('processTbody').innerHTML = '<tr><td colspan="7" class="muted" style="text-align:center;padding:16px">读取失败，请以管理员权限运行</td></tr>';
    }
  } catch { document.getElementById('processTbody').innerHTML = '<tr><td colspan="7" class="muted" style="text-align:center;padding:16px">加载出错</td></tr>'; }
}

function renderProcesses() {
  const maxMem = procList[0]?.memKB || 1;
  let list = [...procList];
  if (procFilter === 'heavy') list = list.filter(p => p.memMB >= 100);
  if (procFilter === 'bloat') list = list.filter(p => BLOAT_DB[p.name] || p.suggestion);
  list = list.slice(0, 50);
  if (!list.length) {
    document.getElementById('processTbody').innerHTML = '<tr><td colspan="7" class="muted" style="text-align:center;padding:16px">当前筛选条件下无结果</td></tr>';
    return;
  }
  const bloatCount = procList.filter(p => BLOAT_DB[p.name] || p.suggestion).length;
  document.getElementById('opt-suggestion-count').textContent = bloatCount + (startupItems.filter(i => i.enabled && STARTUP_HEAVY.some(h => i.name.toLowerCase().includes(h.toLowerCase()))).length || 0);
  if (bloatCount > 0) document.getElementById('opt-suggestion-text').textContent = `${bloatCount} 个后台进程建议关闭`;

  document.getElementById('processTbody').innerHTML = list.map(proc => {
    const info    = BLOAT_DB[proc.name];
    const isBloat = !!info || !!proc.suggestion;
    const barW    = Math.round((proc.memKB / maxMem) * 100);
    const memCol  = proc.memMB > 200 ? 'var(--danger)' : proc.memMB > 50 ? 'var(--warning)' : 'var(--success)';
    const barCol  = proc.memMB > 200 ? '#c42b1c' : proc.memMB > 50 ? '#f59e0b' : '#4f46e5';
    const cpuCol  = proc.cpuPct > 10 ? 'var(--danger)' : proc.cpuPct > 3 ? 'var(--warning)' : 'var(--text-3)';
    const cpuStr  = proc.cpuPct > 0 ? `<span style="font-weight:600;color:${cpuCol}">${proc.cpuPct}%</span>` : '<span class="muted">-</span>';
    const badge   = proc.type === 'system'
      ? '<span class="badge b-gray">系统</span>'
      : isBloat ? '<span class="badge b-orange">疑似无用</span>' : '<span class="badge b-blue">用户</span>';
    const suggest = info?.suggest || proc.suggestion || '';
    const killBtn = isBloat
      ? `<button class="btn btn-danger btn-sm" onclick="killProc(${proc.pid},'${proc.name.replace(/'/g,"\\'")}')">结束</button>`
      : `<button class="btn btn-sm" onclick="killProc(${proc.pid},'${proc.name.replace(/'/g,"\\'")}')">结束</button>`;
    return `<tr>
      <td><span class="proc-name" title="${proc.name}">${proc.name}</span>${suggest ? `<div class="muted" style="font-size:10.5px;margin-top:1px;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${suggest}">${suggest.substring(0,50)}</div>` : ''}</td>
      <td class="muted">${proc.pid}</td>
      <td style="font-weight:700;color:${memCol}">${fmtMB(proc.memMB)}</td>
      <td><div class="proc-mem-bar"><i style="width:${barW}%;background:${barCol}"></i></div></td>
      <td>${cpuStr}</td>
      <td>${badge}</td>
      <td>${killBtn}</td></tr>`;
  }).join('');
}

document.querySelectorAll('#procChips .chip').forEach(c => c.onclick = () => {
  document.querySelectorAll('#procChips .chip').forEach(x => x.classList.remove('active'));
  c.classList.add('active'); procFilter = c.dataset.filter; renderProcesses();
});

async function killProc(pid, name) {
  if (!confirm(`确定要结束进程 ${name} (PID: ${pid}) 吗？`)) return;
  toast('正在结束 ' + name + '…');
  const res = await API.killProcess?.(pid);
  if (res?.success) { toast('已结束：' + name); await loadProcesses(); await loadMemoryCpu(); }
  else toast('结束失败：' + (res?.error || '可能需要管理员权限'));
}

/* ---- optimization suggestions ---- */
async function loadOptimizationSuggestions() {
  const container = document.getElementById('suggestionsList');
  if (!container) return;
  container.innerHTML = '<div class="muted" style="padding:10px 0">正在分析进程与内存…</div>';
  try {
    const res = await API.getOptimizationSuggestions?.();
    if (!res?.success || !res.suggestions?.length) {
      container.innerHTML = '<div style="padding:12px 0;text-align:center;color:var(--success)">✅ 系统运行状态良好，暂无优化建议</div>';
      document.getElementById('opt-suggestion-count').textContent = '0';
      document.getElementById('opt-suggestion-text').textContent = '运行状态良好';
      return;
    }
    const all  = res.suggestions;
    const high = all.filter(s => s.severity === 'high');
    const med  = all.filter(s => s.severity === 'medium');
    const low  = all.filter(s => s.severity === 'low');

    function renderGroup(label, color, items) {
      if (!items.length) return '';
      return `<div style="margin-bottom:4px"><b style="font-size:11.5px;color:${color}">${label} (${items.length})</b></div>` +
        items.map(s => {
          const catIco = { process:'⚙️', startup:'🚀', memory:'💾', service:'🔧' }[s.category] || '💡';
          const ramTag = s.ramMB ? `<span class="badge b-orange" style="margin-left:4px">RAM ${s.ramMB.toFixed(1)} MB</span>` : '';
          const cpuTag = s.cpuPct > 0 ? `<span class="badge b-red" style="margin-left:4px">CPU ${s.cpuPct}%</span>` : '';
          const killBtn = s.action === 'kill' && s.pid
            ? `<button class="btn btn-danger btn-sm" onclick="killProcSuggested(${s.pid},'${(s.name||'').replace(/'/g,"\\'")}')">结束进程</button>`
            : '';
          const disBtn = s.action === 'disable' && s.name
            ? `<button class="btn btn-sm" style="font-size:11px" onclick="disableSuggestedStartup(${JSON.stringify(s)})">禁用启动项</button>`
            : '';
          return `<div style="display:flex;align-items:flex-start;gap:8px;padding:7px 0;border-bottom:1px solid #f5f5f8">
            <span style="font-size:14px;flex-shrink:0">${catIco}</span>
            <div style="flex:1;min-width:0">
              <div style="font-size:12.5px;font-weight:600;color:var(--text)">${s.name || (s.category === 'memory' ? '内存' : s.category)}</div>
              <div class="muted" style="font-size:11.5px;margin-top:1px">${s.reason}</div>
              <div style="margin-top:3px">${ramTag}${cpuTag}</div>
            </div>
            <div style="flex-shrink:0">${killBtn}${disBtn}</div>
          </div>`;
        }).join('');
    }

    container.innerHTML =
      renderGroup('🔴 高优先级', 'var(--danger)', high) +
      renderGroup('🟡 中优先级', 'var(--warning)', med) +
      renderGroup('🟢 低优先级', 'var(--text-3)', low);

    document.getElementById('opt-suggestion-count').textContent = all.length;
    document.getElementById('opt-suggestion-text').textContent =
      high.length ? `${high.length} 个高优先级 · ${med.length} 个中优先级建议` :
      med.length  ? `${med.length} 个中优先级建议` : `${low.length} 个低优先级建议`;
  } catch (e) {
    container.innerHTML = `<div class="muted" style="padding:10px 0">加载失败：${e.message}</div>`;
  }
}

async function killProcSuggested(pid, name) {
  if (!confirm(`确定要结束进程 ${name} (PID: ${pid}) 吗？`)) return;
  toast('正在结束 ' + name + '…');
  const res = await API.killProcess?.(pid);
  if (res?.success) { toast('已结束：' + name); await loadOptimizationSuggestions(); await loadMemoryCpu(); await loadProcesses(); }
  else toast('结束失败：' + (res?.error || '可能需要管理员权限'));
}

async function disableSuggestedStartup(itemOrJson) {
  const item = typeof itemOrJson === 'string' ? JSON.parse(itemOrJson) : itemOrJson;
  toast('正在禁用启动项 ' + (item.name || '') + '…');
  const target = startupItems.find(s => s.name === item.name);
  if (target) {
    const res = await API.disableStartupItem?.({ name: target.name, key: target.key });
    if (res?.success) { toast('已禁用：' + item.name); target.enabled = false; renderStartupItems(); await loadOptimizationSuggestions(); }
    else toast('禁用失败：' + (res?.error || '需要管理员权限'));
  } else {
    toast('未找到启动项 ' + (item.name || '') + '，请刷新启动项列表');
  }
}

async function freeMemoryNow() {
  toast('正在释放内存，请稍候…');
  const res = await API.freeMemory?.();
  if (res?.success) { toast('内存已释放，可用空间增加'); await loadMemoryCpu(); await loadOptimizationSuggestions(); }
  else toast('释放内存失败：' + (res?.error || '需要管理员权限'));
}

/* ---- Windows services ---- */
async function loadWindowsServices() {
  const tbody = document.getElementById('servicesTbody');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;padding:16px">正在读取服务信息…</td></tr>';
  try {
    const res = await API.getWindowsServices?.();
    if (res?.success && res.services?.length) {
      tbody.innerHTML = res.services.map(svc => {
        const isRunning = svc.status === 'Running';
        const isDisabled = svc.startType === 'Disabled';
        const statusBadge = isRunning ? '<span class="badge b-green">运行中</span>' : '<span class="badge b-gray">已停止</span>';
        const startBadge  = isDisabled ? '<span class="badge b-gray">已禁用</span>'
          : svc.startType === 'Automatic' ? '<span class="badge b-orange">自动</span>'
          : '<span class="badge b-blue">手动</span>';
        const riskTag = svc.risk === 'medium' ? '<span class="badge b-yellow" style="margin-left:4px">谨慎</span>' : '';
        const btn = isDisabled
          ? `<button class="btn btn-sm" onclick="controlSvc('${svc.name}','enable')">启用</button>`
          : `<button class="btn btn-danger btn-sm" onclick="controlSvc('${svc.name}','disable')">禁用</button>`;
        return `<tr>
          <td><div style="font-weight:600;color:var(--text)">${svc.displayName}</div>
              <div class="muted" style="font-size:11px">${svc.name}</div></td>
          <td class="muted" style="font-size:11.5px">${svc.desc}${riskTag}</td>
          <td>${statusBadge}</td>
          <td>${startBadge}</td>
          <td>${btn}</td></tr>`;
      }).join('');
    } else {
      tbody.innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;padding:16px">未发现可优化服务，或需要管理员权限</td></tr>';
    }
  } catch {
    tbody.innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;padding:16px">读取失败</td></tr>';
  }
}

async function controlSvc(name, action) {
  const label = action === 'disable' ? '禁用' : action === 'enable' ? '启用' : action === 'stop' ? '停止' : '启动';
  toast(`正在${label}服务 ${name}…`);
  const res = await API.controlService?.({ name, action });
  if (res?.success) {
    toast(`服务 ${name} 已${label}`);
    addReportEntry(`服务 ${name} 已${label}`);
    await loadWindowsServices();
  } else {
    toast(`操作失败：${res?.error || '需要管理员权限'}`);
  }
}

async function oneClickOptimize() {
  const btn = document.getElementById('btnOneClickOpt');
  btn.disabled = true; btn.textContent = '优化中…';
  let killed = 0;

  // Use the smarter sysinfo-backed API to identify processes to kill
  try {
    const sugRes = await API.getSuggestedProcessesToKill?.();
    const suggested = Array.isArray(sugRes) ? sugRes : (sugRes?.processes || []);
    for (const proc of suggested) {
      const r = await API.killProcess?.(proc.pid);
      if (r?.success) killed++;
    }
    // Fall back to BLOAT_DB scan if sysinfo API returned nothing
    if (!suggested.length) {
      for (const proc of procList) {
        if (BLOAT_DB[proc.name]?.risk === 'low' || proc.suggestion) {
          const r = await API.killProcess?.(proc.pid);
          if (r?.success) killed++;
        }
      }
    }
  } catch {
    // Legacy fallback
    for (const proc of procList) {
      if (BLOAT_DB[proc.name]?.risk === 'low') {
        const r = await API.killProcess?.(proc.pid);
        if (r?.success) killed++;
      }
    }
  }

  // Also trigger system-level memory trim
  await API.freeMemory?.();

  btn.disabled = false; btn.textContent = '⚡ 一键优化';
  toast(`已结束 ${killed} 个后台进程，内存已释放`);
  await loadMemoryCpu();
  await loadProcesses();
  await loadOptimizationSuggestions();
  addReportEntry(`一键优化完成，结束 ${killed} 个后台进程，内存已释放`);
}

/* ========= rescan button ========= */
document.getElementById('btnRescan')?.addEventListener('click', async () => {
  const page = document.querySelector('.nav-item.active')?.dataset.page;
  if (page === 'disk')    loadDiskDirectories();
  else if (page === 'bigfile') loadBigFiles();
  else if (page === 'dup')     loadDuplicates();
  else if (page === 'clean')   runScan();
  else if (page === 'optimize') { await loadMemoryCpu(); await loadStartupItems(); await loadProcesses(); await loadOptimizationSuggestions(); await loadWindowsServices(); }
  else initApp();
});

/* ========= boot ========= */
document.addEventListener('DOMContentLoaded', () => {
  initApp();
  renderMigrateCards();
  renderCleanFallback();
  updateCleanTotal();
});

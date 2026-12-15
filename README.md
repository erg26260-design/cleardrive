# ClearDrive 净盘

> 开源的 Windows C 盘空间清理与数据迁移工具：Electron 界面 + C# 原生 Helper。清理与迁移逻辑全部在本机执行，没有内置遥测或文件上传。

ClearDrive 净盘帮你快速看清 C 盘空间被什么占用，清理常见垃圾，并把占用最大的数据目录（微信 / QQ / 浏览器 / 开发工具等）迁移到其他磁盘。

> [!WARNING]
> 本项目仍处于早期开发阶段，属于个人开源项目，尚未经过大规模用户和复杂系统环境的验证。清理、结束进程、禁用启动项、启停服务和迁移目录都可能影响系统或软件。请先备份重要数据并确认自己在做什么，使用风险自负。项目不提供任何明示或暗示的担保。

## 功能

- **磁盘总览**：查看系统盘与其他磁盘的容量占用，以及内存、CPU 概览。
- **C 盘清理**：扫描用户临时文件、系统临时文件、Windows 更新下载缓存、Edge / Chrome 缓存、Windows 错误报告、崩溃转储、缩略图缓存、回收站、90 天前的安装包等；支持进度显示与白名单跳过。
- **磁盘空间分析**：按目录逐层分析磁盘空间占用，支持分页浏览和打开文件所在位置。
- **大文件查找**：按体积阈值查找全盘大文件，可批量移入回收站。
- **重复文件查找**：按文件内容做 SHA-256 精确查重，每组至少保留一份，删除移入回收站。
- **数据目录迁移**：识别常见大占用目录并迁移到其他磁盘，包括微信、QQ、钉钉、飞书、腾讯会议、Chrome、Edge、VS Code、Cursor、Trae、Postman、DBeaver、Tabby、百度网盘等。流程为「测量 → 复制 → 大小/修改时间校验 → 原目录备份 → 创建目录联接（junction）」，迁移前请退出相关软件。
- **软件管理**：读取已安装软件、占用与最近使用时间，支持卸载与卸载残留清理（取决于注册表信息完整度）。
- **文件搜索**：原生文件索引，按名称快速查找文件和文件夹。
- **性能与启动项**：查看/结束进程；通过 Windows 标准 StartupApproved 机制禁用启动项；查看和调整部分系统服务；释放内存。
- **白名单与设置**：跳过受保护路径、低空间提醒、跟随系统深色模式。

## 已知限制与安全说明

- 目前**没有试用、授权、支付、自动更新、代码签名或崩溃上报**。构建产物未签名，Windows SmartScreen / 杀毒软件可能给出风险提示。
- 垃圾清理和回收站清理是**永久删除**；大文件 / 重复文件删除会移入回收站。清理前请确认内容并善用白名单。
- 部分设置项（如「自动定期扫描」「安全删除」「开机启动」）尚未完整接线，界面文案与实现可能不一致；低空间提醒阈值目前也为固定值。详见源码。
- 打包后的应用请求管理员权限；进程结束、服务控制、系统目录清理等能力依赖管理员权限。请仅从可信来源获取构建产物。
- 迁移依赖 NTFS 目录联接：目标目录被移动或删除会导致原路径失效。请保留迁移产生的备份，直到确认对应软件正常，并保持目标磁盘在线。
- 查重和大文件扫描可能耗时较长并占用磁盘 IO；结束进程、修改启动项/服务属于高级操作，不清楚用途的对象请不要操作。
- 当前使用 Electron 33，尚未升级到受支持的版本；文件搜索索引会在应用启动时建立。应用尚未做完整的性能与安全性审计。
- 尚未提供自动化测试，欢迎补充问题反馈与 PR。

## 技术栈

| 部分 | 说明 |
| --- | --- |
| 桌面壳 | Electron 33、electron-builder（NSIS 安装包 + portable） |
| 界面 | 单页 HTML / CSS / JS，无前端框架 |
| 原生能力 | C#（.NET Framework 4.x，构建时用系统自带 `csc.exe` 编译为一个 helper exe），负责文件枚举、查重扫描、磁盘分析、启动项、文件索引等 |
| 文件处理 | Node.js `fs`、Worker Threads、SHA-256 |
| 平台 | Windows 10 / 11 x64 |

## 开发

环境要求：

- Windows 10 / 11 x64
- Node.js 18+（建议使用当前 LTS）与 npm
- .NET Framework 4.x（Windows 10 / 11 默认自带；编译脚本使用 `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`）

```powershell
npm install
npm start          # 编译 C# helper 并启动 Electron
npm run build      # 生成 NSIS 安装包与便携版到 dist/
npm run portable   # 仅生成便携版
```

说明：

- `.npmrc` 默认指向 npmmirror 镜像；海外网络环境可删除或改为官方 registry。
- `npm start` 用于开发调试；需要测试提权功能时请以管理员身份运行终端。
- `dist/`、`build/` 为构建产物，不纳入版本库。
- 目前没有 ESLint 和自动化测试；提交前至少执行一次 `npm start` 冒烟测试。

## 项目结构

```text
.
├─ main.js                       # Electron 主进程、IPC、托盘、磁盘监控
├─ preload.js                    # contextBridge 白名单 IPC
├─ src/
│  ├─ main/                      # 扫描 / 清理 / 迁移 / 系统信息模块
│  │  ├─ *.js                    # 主进程逻辑
│  │  └─ *.cs                    # C# 原生 helper 源码
│  └─ renderer/
│     └─ index.html              # 应用界面与渲染逻辑
├─ scripts/
│  └─ build-windows-helper.js    # 打包前编译 C# helper
├─ 原型设计/                      # Logo 与图标资源
├─ 原型设计new/                   # UI 原型与设计说明
└─ package.json
```

`src/renderer.js` 与 `src/index.html` 是早期版本遗留文件，当前应用加载的是 `src/renderer/index.html`。

## 参与贡献

欢迎 Issue 和 PR。涉及删除、迁移、服务/启动项、注册表等破坏性能力的改动，请：

1. 说明风险与回滚方式；
2. 尽量在干净的虚拟机里验证；
3. 不要加入广告、浏览器劫持、静默安装/捆绑、未经同意的遥测，或伪造扫描结果等行为——这与项目定位不符。

## 打赏

公开仓库不包含赞赏码图片。如果你在本地维护自己的构建，可以将图片放到 `src/renderer/donation-qr.jpg`，界面会自动显示；仓库版本会显示相应提示。也欢迎通过 Star、Issue/PR 和实际测试反馈来支持项目。

## License

[MIT](LICENSE) © 2026 ergou

---

**English summary**: ClearDrive is an early-stage open-source (MIT) Windows C-drive cleanup and data-migration utility built with Electron and a C# native helper. It runs locally, targets Windows 10/11 x64, and is not code-signed. Use at your own risk.

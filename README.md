# NexClip Windows 桌面端（Tauri 版）

NexClip Windows 桌面端的下一代实现：**Tauri 2 + React 18 + antd 5**（前端）与 **Rust**（后端），
替代此前的 WinUI 3 版本（WinUI 源码在 `Windows-WinUI` 分支留存）。

当前正式版 **2.0.8.4**，适用于 Windows x64。
[下载安装包](https://update.157342.xyz/releases/NexClip_Tauri_2.0.8.4_x64-setup.exe) ·
[发布说明](docs/releases/v2.0.8.4.md)

安装前请退出旧 WinUI 客户端。Tauri 使用独立安装目录与卸载项，共用旧版的配置、历史与自启动设置；
请一次只运行一个版本。卸载 Tauri 后返回 WinUI 时，请在旧版设置中重新开启需要的开机自启动。

---

## 核心特性

- **轻量运行时**：Tauri 2 + 系统 WebView2，告别 .NET / WinAppSDK 运行环境依赖。
- **桌面窗口**：主剪贴板弹窗（无边框、光标处呼出）、设置窗口、智能直达 toast、截图与贴图窗口。
- **多种剪贴板类型**：纯文本、HTML、高清图片、文件元数据，去重入库。
- **系统托盘与全局热键**：呼出主面板 / 打开直达链接 / 置顶切换等，均可配置。
- **多设备同步**：REST + 原生 WebSocket 推送（协议见 `docs/ws-protocol.md`），
  支持配对码配对、文本与二进制文件互传、持久化消息记录。超过 10 MB 的图片保留本地提示，不自动同步。
- **截图与贴图**：区域截图、标注编辑、滚动截图与桌面贴图。
- **全局批注**　按 `Ctrl+Alt+D` 在光标所在屏幕上批注，快捷键可在「设置 → 截图 → 全局快捷键」修改。拖动工具栏左侧手柄可移动工具栏。未在输入时按 `Esc` 或再次按快捷键清空并退出。
  - 点击「选择」后点选已有标注，可拖动、缩放或修改样式。点击空白处取消选择，按 `Delete` 或 `Backspace` 删除选中的标注。
  - 点击「高亮」使用荧光笔，可切换手绘和直线。选择「标号」后逐次点击放置编号，编号从 1 自动递增。
  - 点击「橡皮」可切换擦除模式。「像素擦除」只擦去圆形光标经过的部分，滚动范围按钮可调节大小。「整笔擦除」删除点中或划过的整个标注，按 `Ctrl+Z` 可撤销一次擦除。
  - 选用椭圆时按住 `Shift` 可画正圆。激光笔随指针移动，按住左键拖动会留下自动淡出的轨迹。
  - 选择「文字」后拖出文本框，按 `Shift+Enter` 换行，按 `Enter` 确认，双击文字可重新编辑。输入时按 `Esc` 取消本次编辑。
- **智能直达 (SmartAction)**：链接 / 网盘 / 色值 / 本地路径 / 提取码识别与一键直达。
- **拼音与全文检索**：拼音首字母与全拼模糊搜索历史记录。
- **应用内更新**：自动检查签名清单、后台下载、SHA-256 校验，空闲时原地更新并重启。

### 截图快捷键

“设置 → 截图 → 截图输出分辨率”默认保留原始像素，可选择长边上限或输入 1–32768 像素。复制和保存时等比缩小，滚动长图按宽度缩小。截图生成的贴图沿用创建时的输出设置，标注编辑、取色和 OCR 始终使用原图。

选区、整屏和活动窗口截图优先处理已注册的按键组合，同时保留 Windows 系统热键作为后备。长按只触发一次。关闭「启用截图」会释放这三个快捷键；如需把按键留给某个软件，在「设置 → 截图 → 忽略快捷键的应用」添加它的进程名。

启动或从忽略列表中的应用切回时，如果快捷键被占用，NexClip 会每两秒重试注册，直到占用解除。设置新快捷键时出现冲突会保留原有设置。Windows 安全桌面或独占输入环境下无法保证响应。

### UU 远程与剪贴板

在 NexClip 的 **设置 → 剪贴板 → 远控软件** 中，可以为 **UU 远程** 设置「禁用本机剪贴板」。该开关默认开启，升级会保留之前的选择。关闭后，下次从 NexClip 启动的 UU 主控端保留普通剪贴板权限。切换开关不会启动或退出 UU。

手动启动时，在设置里点击软件名称旁的 **受限启动** 或 **普通启动**。NexClip 托盘菜单不再提供 UU 启动入口。

**设置 → 剪贴板 → 远控软件 → UU 远程跟随 NexClip 启动** 默认关闭。开启后，下次启动 NexClip 时会按已保存的剪贴板权限在后台启动 UU 远程。手动打开 NexClip 和开机自启都生效。切换开关、呼出剪贴板、打开设置均不会启动 UU。

跟随启动使用 UU 自带的 `--auto-run` 参数，保留 UU 托盘入口。已运行的主控端会保留原有权限。若要由 NexClip 负责受限启动，建议在 UU 设置中关闭它自己的开机自启，避免 UU 抢先启动。NexClip 不修改 UU 的开机启动项。

开关控制下次从 NexClip 启动时的行为。**当前权限看软件名称下方的状态**。启动后、设置窗口重新获得焦点或点击开关左侧的 **刷新** 图标时，NexClip 会只读检查当前主控端的 Windows 窗口站权限。刷新不会启动客户端，也不会更改现有进程的权限。

- **已确认：主控端无本机剪贴板访问权限**：当前检查到的主控端窗口站句柄均不含剪贴板权限。
- **隔离未生效**：开关已打开，当前主控端仍有访问权限。客户端转交启动且没有继承受限句柄时可能发生这种情况。
- **暂时读不到**：进程还在初始化、系统不允许查询或权限结果不一致。请稍后刷新。

NexClip 优先从本机注册的 `GameViewerService` 安装路径定位 UU，再到 Windows 的 `Program Files` 和 `Program Files (x86)` 下查找 `Netease\GameViewer\bin\GameViewer.exe`。未注册服务的便携版可能显示为未找到。

受限启动前，NexClip 会验证 Windows 是否拒绝测试进程打开剪贴板。UU 需要同一安装目录下的官方启动器和主控端。NexClip 只在本次启动交接期间使用 Windows 调试事件，在新主控端执行前取得本次启动参数，按相同路径和参数创建继承受限窗口站的主控端。参数不写入日志或配置。交接阶段不运行未隔离的主控端和崩溃报告子进程。启动完成后主控端不受调试。

UU 受限启动、权限自检和状态检查均内置于 NexClip，随 Windows 客户端一起安装和更新。手动和跟随启动使用同一套权限设置。受限主控端无法自行创建子进程，依赖子进程的部分功能可能受限。若当前 Windows 策略或 UU 版本不支持隔离，NexClip 会取消本次受限启动并提示原因，不会自动改为普通启动。

通过 UU 自身快捷方式、开机自启项或其他服务启动的进程，以及 UU 被控端，都不受此启动权限设置影响。NexClip 不会结束远控或强行释放已有的锁。

**设置 → 剪贴板 → 监听 → 过滤剪贴板来源** 控制历史采集。开启时，NexClip 忽略 UU 远程和自定义过滤进程写入的内容。其他远控软件默认按普通应用处理，复制的内容可能进入历史并同步。如需排除某个应用，请将它添加到「自定义过滤进程」。

---

## 构建与开发

### 环境要求
- Windows 10 (1809+) 或 Windows 11
- Node.js 20.19+ 或 22.12+ 与 npm（本次构建使用 24.16.0）
- Rust stable（MSVC 工具链；本次构建使用 1.96.0）
- Visual Studio Build Tools（C++17 与 Windows SDK）
- WebView2 Runtime（Win11 自带）

### 常用命令

```bash
npm ci               # 按锁文件安装前端依赖（首次）

npm run tauri dev    # 开发模式（Vite 1420 端口 + Rust 增量编译）
npm run tauri build  # 打包 NSIS 安装包
npm run build        # 仅构建前端（tsc --noEmit + vite build）
cargo test --manifest-path src-tauri/Cargo.toml

# 内置远控剪贴板权限自检（退出码 0 表示通过；只启动测试进程）
./src-tauri/target/release/nexclip-tauri.exe --nexclip-remote-self-test

# 原生剪贴板占用回归（单独进程运行；验证立即暂停与释放后恢复）
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib platform::monitor::contention_tests::lock_only_clipboard_contention -- --exact --ignored --nocapture --test-threads=1

# 截图界面回归（先启动 Vite；NEXCLIP_PLAYWRIGHT 可指定 Playwright 模块路径）
node scripts/verify-screenshot.mjs
node scripts/verify-ui.mjs --annotation

# 原生后台截图回归（先运行 npm run build；会短暂显示截图覆盖窗，不打开用户数据库）
cargo run --manifest-path src-tauri/Cargo.toml --example verify_background_screenshot --features tauri/custom-protocol

# 真实数据兼容性验证（拷贝 %LOCALAPPDATA%\NexClip 到临时目录校验，不碰原库）
cargo run --example verify_compat --manifest-path src-tauri/Cargo.toml
```

---

## 目录结构

```
src/                  # React 前端（按 Tauri 窗口 label 路由）
├── pages/            # ClipboardPopup / Settings / TransferChat / LinkToast
└── ipc/              # invoke 封装（history / chat / settings）
src-tauri/            # Rust 后端
└── src/
        ├── lib.rs        # 窗口 / 托盘 / 热键总装
        ├── capture.rs    # 剪贴板采集管线（防环 / 去抖 / 过滤）
        ├── commands/     # 前后端 IPC 命令
        ├── history/      # SQLite 存储（WAL + 兼容迁移）+ 拼音检索
        ├── sync/         # REST API + 原生 WS 推送 + 同步引擎
        ├── smart.rs      # 智能直达识别
        ├── screenshot/   # 截图 / 滚动截图 / 贴图
        ├── update.rs     # 应用内更新
        └── platform/     # 热键 / 监听 / 写入线程 / 粘贴回注
```

---

## 数据兼容

新版本直接打开旧 WinUI 版的 `%LOCALAPPDATA%\NexClip\history.db`：
建表用 `CREATE TABLE IF NOT EXISTS`，新列按 `PRAGMA table_info` 逐列 `ALTER TABLE` 迁移，
存量数据自动回填内容哈希与拼音索引。

安装目录默认为 `%LOCALAPPDATA%\NexClip Tauri`，配置目录为 `%APPDATA%\NexClip`，
默认数据目录为 `%LOCALAPPDATA%\NexClip`（自定义数据目录按已有设置使用）。卸载保留共用的配置与历史。

新版客户端只读取官方签名的 `stable-windowsTauri.json`，不依赖剪贴板服务器地址。下载默认优先使用 R2，其次为原站和 GitHub。

“设置 → 通用”可控制自动下载和空闲安装。默认收起窗口且电脑空闲 5 分钟后，已安装的客户端通过 NSIS `/UPDATE` 原地升级并在后台重启，保留配置、历史和快捷方式。截图、标注、贴图、文件传输和 OCR 引擎下载期间会推迟更新。“设置 → 关于”可取消下载、查看进度或立即更新。开发版和独立副本不自动安装。

### 发布直连通道

GitHub Release 发布后，还需要将同一安装包同步到直连服务器。将安装包归档到
`release-out/NexClip_Tauri_<version>_x64-setup.exe`。在 `docs/releases/v<version>.md` 的单一
`## Windows` 段中列出应用内更新卡片要显示的全部改动，按需使用三级标题分组。然后执行以下命令。

```bash
node --test scripts/publish-direct.test.mjs
node scripts/publish-direct.mjs --publish 2.0.8.4
```

脚本使用已登录的 `gh` 校对 GitHub 资产摘要，再通过 SSH 上传并校验安装包，备份并原子替换
`version.json` 的 `windowsTauri` 段，保留 WinUI、Android 和其他字段，最后通过公网重新下载验证。
默认 SSH 入口为 `root@47.116.39.247`，可用最后一个参数指定其他 SSH 主机。
服务器发布目录为 `/var/www/nexclip-server/releases`，由现有静态路由提供，无需重启服务。

以上只更新旧版通道。正式发布还需在私有发布仓库按 `scripts/UPDATES.md` 完成签名并发布到 R2，平台参数用 `windowsTauri`。

四段热修订版本在 Cargo、npm 和 Tauri 配置中使用 SemVer 数字构建元数据（例如 `2.0.3+1`）。
Windows 数字文件版本、应用界面、设备上报和更新渠道使用 `2.0.3.1`；安装器的卸载注册项保留
内部 SemVer 格式，以兼容 Tauri 安装器的版本比较。

---

## 独立分支

```bash
git clone -b Windows-Tauri https://github.com/yixing233/nexclip.git
```

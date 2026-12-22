# NexClip Android 客户端

NexClip Android 端是基于 Jetpack Compose 与 Miuix 设计风格打造的高性能剪贴板同步工具。

当前正式版 **20261222.01**。
[下载安装包](https://update.157342.xyz/releases/NexClip_v20261222.01_Android.apk) ·
[发布说明](docs/releases/v20261222.01.md)

支持 **Android 12（API 31）及以上**，当前 APK 面向 arm64-v8a 设备。
Android 12 / 12L 保留普通背景模糊、半透明表面和动画；Android 13 及以上使用玻璃折射与着色器特效。
适配说明与验证清单见 [Android 12 compatibility](docs/android-12-compatibility.md)。
历史保留策略、记录丢失原因与修复说明见 [剪贴板历史完整性](docs/clipboard-history-integrity.md)。

---

## 核心特性

- **现代设计语言**：遵循 HyperOS / Miuix 视觉规范，提供精致的分类胶囊与筛选卡片设计。
- **Pad 自适应布局**：宽窗口使用侧边导航，首页卡片双列，剪贴板与设置采用双栏；分屏窄窗口自动切回单栏。详见 [平板适配说明](docs/tablet-layout.md)。
- **HyperOS 灵动超级岛**：原生集成 FocusNotification API，支持流光呼吸灯效与大小超级岛实时状态通知。
- **全方位后台监听方案**：
  - **Xposed / LSPosed 模式**：通过 Hook 系统剪贴板服务实现 100% 无感后台同步与防休眠。
  - **Shizuku 模式**：免 Root 通过 ADB 权限提权获取系统剪贴板监听能力。
  - **前台常驻服务**：适配各品牌系统的后台存活策略。
- **智能动作引擎 (SmartAction)**：快速识别链接、电话、验证码、IP、邮箱、快递单号并提供上下文快捷操作。
- **拼音与多维度筛选**：支持汉字全拼、首字母快速搜索，支持按设备、日期、类型进行复合筛选。
- **双向实时同步**：基于 SignalR 协议保持长连接，剪贴板变更毫秒级双向流转。

---

## 构建与开发

### 环境要求
- JDK 17 或更高版本
- Android Studio Ladybug (2024.2+) 或更高版本
- Android SDK Platform 35+

### 编译指令

```powershell
# 编译 Debug APK
.\gradlew.bat assembleDebug

# 编译 Release APK
.\gradlew.bat assembleRelease
```

发布 GitHub Release 后同步 Android 直连下载通道：

```powershell
node --test scripts/publish-direct.test.mjs
node scripts/publish-direct.mjs --publish 20261222.01
```

以上只更新旧版通道。还需在 `server` 分支按 `scripts/UPDATES.md` 完成签名并发布到 R2，平台参数用 `android`。新版客户端只读取官方签名的 `stable-android.json`，默认从 R2 下载，失败后依次使用官方镜像和 GitHub。

---

## 独立分支

本项目已支持独立分支拉取与开发：
```bash
git clone -b android https://github.com/yixing233/nexclip.git
```
拉取后根目录即为 Android Studio 标准工程，可直接打开导入。

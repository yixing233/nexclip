# NexClip Android 客户端

NexClip Android 端是基于 Jetpack Compose 与 Miuix 设计风格打造的高性能剪贴板同步工具。

当前正式版 **20261224.01**。
[下载安装包](https://update.157342.xyz/releases/NexClip_v20261224.01_Android.apk) ·
[发布说明](docs/releases/v20261224.01.md)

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
node scripts/publish-direct.mjs --publish 20261224.01
```

以上只更新原站安装包和 `version.json`。还需在私有 `server` 分支按 `scripts/UPDATES.md` 完成签名并发布到 R2，平台参数用 `android`。安装包默认从 R2 下载，失败后依次使用官方镜像和 GitHub。

### 从日期版本升级到 1.0.0

1. 先发布包含新检测逻辑的日期过渡版，版本名晚于 `20261222.02`，`versionCode` 大于 15。保持应用 ID 和 APK 签名不变。确认 R2 和原站的 `stable-android.json` 与 `stable-android-v2.json` 指向同一过渡版。
2. 再发布 `1.0.0`，继续递增 `versionCode`。使用 `v1.0.0` 标签和 `NexClip_v1.0.0_Android.apk` 文件名。三段式正式版只更新 `version.json` 的 `androidV2` 和新版签名清单。保留旧版入口和过渡版 APK，错过过渡版的用户仍可分两次升级。
3. 自动和手动检查均优先读取 R2 的新版签名清单，失败后尝试原站。仅日期版本在两个来源均返回 404 时兼容旧版签名清单。安装新版本后，首次自动检查不受上一版本检查间隔限制，仍遵循用户的自动检查开关。

更新资格只看已验签的 `versionCode` 是否高于本机值。展示名支持 `YYYYMMDD.NN` 和 `MAJOR.MINOR.PATCH`。历史说明按日期版在前、三段式版本在后的顺序筛选，再从新到旧显示。

---

## 独立分支

本项目已支持独立分支拉取与开发：
```bash
git clone -b android https://github.com/yixing233/nexclip.git
```
拉取后根目录即为 Android Studio 标准工程，可直接打开导入。

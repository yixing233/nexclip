# NexClip

NexClip 支持 Windows 和 Android 之间的剪贴板同步、历史记录与文件互传，也可通过浏览器访问已配对的设备组。

[官网及客户端下载](https://nexclip.157342.xyz/) · [版本发布](https://github.com/yixing233/nexclip/releases)

## 选择源码分支

| 分支 | 内容 | 状态 |
| --- | --- | --- |
| [Windows-Tauri](https://github.com/yixing233/nexclip/tree/Windows-Tauri) | Windows 桌面端，Tauri、React 和 Rust | 主力客户端 |
| [android](https://github.com/yixing233/nexclip/tree/android) | Android 客户端，Kotlin 和 Compose | 持续维护 |
| [server](https://github.com/yixing233/nexclip/tree/server) | 自建同步服务，Node.js 和 TypeScript | 持续维护 |
| [web](https://github.com/yixing233/nexclip/tree/web) | 官网与配对用户的 Web 客户端 | 持续维护 |
| [master](https://github.com/yixing233/nexclip/tree/master) | 项目导航和历史发布说明 | 默认分支 |

## 自建服务

1. 按 server 分支的 README 安装 Node.js 依赖并设置随机接入码。请使用独立的数据库和图片目录。
2. 通过 HTTPS 提供服务，并为 WebSocket 配置反向代理。需要网页端时，将 web 分支的构建结果放入服务目录下的 web/dist。
3. 在客户端填写自建地址和接入码。可单独激活创建新组，也可以输入组内已有设备生成的一次性配对码加入该组。

使用官方托管服务时需要获得服务器授权码。请勿将授权码、设备令牌和私有配置提交到 Git。

## 历史版本

`windows` 与 `Windows-WinUI` 为旧版 WinUI 客户端的存档分支，`server-csharp` 保留旧版 .NET 服务端实现。新部署请使用上表中的主力版本。

## 许可

NexClip 公开源码遵循 [GNU GPL v3](LICENSE)。历次发布说明见 [Releases](https://github.com/yixing233/nexclip/releases)。


# NexClip Web

本分支提供官网和配对用户的 Web 客户端。首页位于 /，用户入口为 /index。用户通过接入码和可选的配对码登录，支持同组剪贴板、设备和互传操作。

使用 Node.js 24，依次运行 `npm ci`、`npm run build`、`node --test test/*.test.mjs`。将 dist 复制至自建服务的 web/dist。单独托管时请将 / 路由指向 landing.html，用户端由 index.html 处理，将 API 和 WebSocket 流量转发到同源同步服务。

下载链接优先使用通过签名校验的官方更新清单，网络不可用时保留构建时的版本信息。代码采用 GPL-3.0，见 LICENSE。

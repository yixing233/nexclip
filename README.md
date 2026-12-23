# NexClip 自建同步服务

自建版提供剪贴板同步、历史记录、设备配对、图片和文件互传。使用独立数据目录部署，禁止与其他实例共用数据库或上传目录。

## 启动

使用 Node.js 24 或更高版本，执行以下命令。

~~~sh
npm ci
npm test
node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"
~~~

将最后一行命令生成的随机值写入本地 .env 的 SC_ENROLLMENT_CODE，或通过同名环境变量注入。不要提交或记录该值。未配置时拒绝新设备注册。执行 `npm start`，默认监听 5033 端口。公网部署请使用 HTTPS 反向代理，支持 WebSocket 并限制来源。

## 连接设备

在 Windows、Android 或网页端选择自己的服务器地址，在“服务器授权码”输入自建接入码。首次连接时留空配对码即可创建独立组。加入已有组时还需一台已配对设备提供的一次性 6 位配对码。接入码可重复使用，仅分发给受信任的使用者。更换接入码并重启后，已配对设备继续使用原凭据。

可将 web 分支的构建结果放入 web/dist，或用 SC_WEB_DIST 指定目录。支持 SC_PORT、SC_DB_PATH、SC_IMAGE_PATH、SC_MAX_HISTORY、SC_PAIRING_TTL_SECONDS。其他设置参见 config.example.json。备份时同时保存数据库、图片和配置，密钥应单独保管。

代码采用 GPL-3.0，见 LICENSE。

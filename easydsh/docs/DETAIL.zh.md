**在外也能连上自己的 DSH。** EasyDSH 是一个用来远程连接 DSH 的插件：把本机 DSH Web UI 发布到固定 HTTPS 域名，在手机、平板或另一台电脑的浏览器里，经 Cloudflare Access 登录后即可直接进入自己的 DSH，无需开放入站端口。

- **一键配置**：填写公网主机名与 Cloudflare API Token，自动完成 Access、Tunnel、DNS 与信任主机配置并保存启用。
- **端口自动同步**：DSH 每次启动换用新的本地端口时，自动更新共享 Tunnel 的 ingress 指向。
- **手机安装 PWA**：一键配置会为受管 Access 应用自动补齐 DSH Web UI 的 PWA manifest 与图标静态资源（`/manifest.webmanifest`、`/icon-192.png`、`/icon-512.png`、`/icon-maskable-512.png`、`/apple-touch-icon.png`、`/favicon.svg`、`/favicon-dark.svg` 共 7 条公开路径覆盖），手机浏览器在未登录前也能拉取这些文件，可直接「添加到主屏幕」或安装为 PWA；写入后自动读回核对。
- **凭据安全**：Token、VAPID 私钥与推送订阅记录保存在 DSH Credentials，不写入明文配置、不回显、不记日志。
- **浏览器输入框换行按钮**：在浏览器里使用 DSH 时，输入框右侧（模型入口与发送键之间）提供 32px 的 `↵` 圆钮，点击在草稿光标处插入换行而不发送，方便手机软键盘输入（DSH 桌面客户端不显示该按钮，物理键盘 Shift+Enter 照旧换行）。
- **Web Push 推送通知**：在设置页「推送通知」区段开启后，仅当整个顶层任务完成、任务中断或疑似卡住、或需要你做过程决策（工具审批、用户提问、计划确认、模型暂停目标）时，向已订阅的手机、平板与桌面浏览器发送锁屏安全的脱敏通知；中间 turn、子代理、goal 自动续跑、定时提醒与用户主动取消保持静默。支持多设备订阅、逐台移除与「发送测试通知」；iOS 16.4+ 需先「添加到主屏幕」并从主屏幕图标打开；VAPID 密钥与订阅列表由 DSH Credentials 托管，卸载时一并清理。
- **会话菜单永久删除**：在会话右键菜单新增红色「删除会话」，二次确认后永久删除该会话及其子代理/侧边对话历史，不可恢复；删除成功后自动刷新侧边栏列表，手机、平板与电脑浏览器经 Cloudflare Access 远程访问同样可用，适用于 DSH JSONL 会话存储且会话未被当前 DSH 进程占用的场景（被占用时重启 DSH 后再试）。
- **插件页一键更新**：打开 EasyDSH 包详情页的「设置」页签时，后台检查 GitHub 上游版本（`GET /easydsh/api/update`：`current` 为运行中 DSH 进程加载的版本、`installed` 为当前 profile 磁盘上 `node_modules/easydsh/package.json` 的版本（读不到 profile 或版本时回退到模块自身 `package.json`）、`hasUpdate` 以 `installed` 与上游版本比较、`restartRequired` 表示磁盘已装好但当前 DSH 尚未加载、需要重启；`?refresh=1` 可跳过 1 分钟缓存强制重查）；检测到新版本时在设置页签顶部横幅提供「直接更新」按钮，点击后在后台完成更新，成功后立即再以 `GET /easydsh/api/update?refresh=1` 重查实时状态并按该帧渲染横幅（该重查失败时回退到用更新结果 `after` 与运行中版本本地推导），提示「已安装版本 X，重启 DSH 生效。」；确实已是最新时同一位置提示「插件已是最新版本，无需重复更新。」；磁盘已更新而 DSH 尚未重启（含离线与重开页面）时横幅直接提示「已安装版本 X，重启 DSH 生效。」而不再提供「直接更新」。重启前横幅里的「当前」版本始终是运行中版本，自写插件行在本次更新后也不改写版本显示。
- **自写插件统一更新**：设置页新增「自写插件」区段，列出当前 profile 依赖里来源为 `github:chenpey/...` 且已安装的插件及其上游版本（`@local/easydev` 由 EasyDev 自己的设置页独立管理更新与重启提示，不在本区段列出或更新），逐行点击「更新」即可更新该插件，更新完成后提示需要重启 DSH 才生效；DSH 正在运行任务、存在后台任务或定时提醒时本次更新会暂停并给出说明，一次更新一个插件，该插件可能仍需按其说明执行同步步骤。
- **开始使用**：按 [前置准备手册](preparation-guide.md) 准备域名、API Token 与本机 `cloudflared`，再从下方入口打开 EasyDSH 包详情页的「设置」页签完成配置。

![EasyDSH 配置入口：在 EasyDSH 包详情页的「设置」页签中填写公网主机名与 Cloudflare API Token](config-entry.svg)

## 安装 / 更新 / 卸载

```sh
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
```

三条命令分别完成首次安装、命令行更新与完全卸载；执行后重启 DSH，新会话生效。日常升级也可直接在 EasyDSH 插件「设置」页签的更新横幅点击「直接更新」完成更新，之后同样需要重启 DSH 才生效。

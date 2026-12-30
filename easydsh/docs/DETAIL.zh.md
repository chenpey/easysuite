**在外也能连上自己的 DSH。** EasyDSH 是一个用来远程连接 DSH 的插件：把本机 DSH Web UI 发布到固定 HTTPS 域名，在手机、平板或另一台电脑的浏览器里，经 Cloudflare Access 登录后即可直接进入自己的 DSH，无需开放入站端口。

- **一键配置**：填写公网主机名与 Cloudflare API Token，自动完成 Access、Tunnel、DNS 与信任主机配置并保存启用。
- **端口自动同步**：DSH 每次启动换用新的本地端口时，自动更新共享 Tunnel 的 ingress 指向。
- **凭据安全**：Token 保存在 DSH Credentials，不写入明文配置、不回显、不记日志。
- **会话菜单永久删除**：在会话右键菜单新增红色「删除会话」，二次确认后永久删除该会话及其子代理/侧边对话历史，不可恢复；删除成功后自动刷新侧边栏列表，手机、平板与电脑浏览器经 Cloudflare Access 远程访问同样可用，适用于 DSH JSONL 会话存储且会话未被当前 DSH 进程占用的场景（被占用时重启 DSH 后再试）。
- **插件页一键更新并重启插件**：打开 EasyDSH 包详情页的「设置」页签时，后台检查 GitHub 上游版本；检测到新版本时在顶部横幅右侧显示「更新并重启插件」按钮，点击后自动完成更新并通过 DSH 原生热重载在进程内重载插件，无需重启整个 DSH 应用；若需要整机重启或热重载失败，页面会区分原因（新版本装到不同目录、无法确认文件变化、宿主未启用热重载、插件由 DSH 组合之外加载、新版本改动宿主模块）给出提示。
- **自写插件统一热更新**：设置页新增「自写插件」区段，列出当前 profile 依赖里来源为 `github:chenpey/...` 且已安装的插件及其上游版本（`@local/easydev` 由 EasyDev 自己的设置页独立管理更新与重启提示，不在本区段列出或更新），逐行点击「更新并热重载」即可更新该插件并通过 DSH 原生热重载在进程内刷新；DSH 正在运行任务、存在后台任务或定时提醒时本次更新会暂停并给出说明，一次更新一个插件，更新完成后提示该插件可能仍需按其说明执行同步步骤或重启 DSH。
- **开始使用**：按 [前置准备手册](preparation-guide.md) 准备域名、API Token 与本机 `cloudflared`，再从下方入口打开 EasyDSH 包详情页的「设置」页签完成配置。

![EasyDSH 配置入口：在 EasyDSH 包详情页的「设置」页签中填写公网主机名与 Cloudflare API Token](config-entry.svg)

## 安装 / 更新 / 卸载

```sh
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
```

三条命令分别完成首次安装、命令行更新与完全卸载；命令行执行后重启 DSH，新会话生效。日常升级也可直接在 EasyDSH 插件「设置」页签的更新横幅点击「更新并重启插件」完成进程内热重载。

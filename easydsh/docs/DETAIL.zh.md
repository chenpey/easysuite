**在外也能连上自己的 DSH。** EasyDSH 是一个用来远程连接 DSH 的插件：把本机 DSH Web UI 发布到固定 HTTPS 域名，在手机、平板或另一台电脑的浏览器里，经 Cloudflare Access 登录后即可直接进入自己的 DSH，无需开放入站端口。

- **一键配置**：填写公网主机名与 Cloudflare API Token，自动完成 Access、Tunnel、DNS 与信任主机配置并保存启用。
- **端口自动同步**：DSH 每次启动换用新的本地端口时，自动更新共享 Tunnel 的 ingress 指向。
- **凭据安全**：Token 保存在 DSH Credentials，不写入明文配置、不回显、不记日志。
- **会话菜单永久删除**：在会话右键菜单新增红色「删除会话」，二次确认后永久删除该会话及其子代理/侧边对话历史，不可恢复；删除成功后自动刷新侧边栏列表，手机、平板与电脑浏览器经 Cloudflare Access 远程访问同样可用，适用于 DSH JSONL 会话存储且会话未被当前 DSH 进程占用的场景（被占用时重启 DSH 后再试）。
- **开始使用**：按 [前置准备手册](preparation-guide.md) 准备域名、API Token 与本机 `cloudflared`，再从下方入口打开 EasyDSH 包详情页的「设置」页签完成配置。

![EasyDSH 配置入口：在 EasyDSH 包详情页的「设置」页签中填写公网主机名与 Cloudflare API Token](config-entry.svg)

## 安装 / 更新 / 卸载

```sh
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
```

三条命令分别完成首次安装、更新与完全卸载；执行后重启 DSH，新会话生效。

**在外也能连上自己的 DSH。** EasyDSH 是一个用来远程连接 DSH 的插件：把本机 DSH Web UI 发布到固定 HTTPS 域名，在手机、平板或另一台电脑的浏览器里，经 Cloudflare Access 登录后即可直接进入自己的 DSH，无需开放入站端口。

- **一键配置**：填写公网主机名与 Cloudflare API Token，自动完成 Access、Tunnel、DNS 与信任主机配置并保存启用。
- **端口自动同步**：DSH 每次启动换用新的本地端口时，自动更新共享 Tunnel 的 ingress 指向。
- **凭据安全**：Token 保存在 DSH Credentials，不写入明文配置、不回显、不记日志。
- **会话菜单永久删除**：在会话右键菜单新增红色「删除会话」，二次确认后永久删除该会话及其子代理/侧边对话历史，不可恢复；删除成功后自动刷新侧边栏列表，手机、平板与电脑浏览器经 Cloudflare Access 远程访问同样可用，适用于 DSH JSONL 会话存储且会话未被当前 DSH 进程占用的场景（被占用时重启 DSH 后再试）。
- **设置页重启与更新**：在 **DSH 设置页 → 重启与更新** 页面，点「仅重启」直接重启 DSH；每个你安装的自写插件（`github:chenpey/...`）各有一行「更新并重启」，也可以点「全部更新并重启」一次性更新全部自写插件；每个插件行还会显示 GitHub 上游最新版本（读取仓库公开的 `package.json`）：有新版本时高亮为「可更新到 x.y.z」并在列表上方汇总「N 个自写插件可更新」，已是最新时显示「已是最新 x.y.z」；这只是提醒、不会自动更新，离线或读取失败时保持静默、只显示已安装版本；支持 macOS / Windows / Linux：macOS 请求 DSH 优雅退出、确认退出后按进程真实退出（最多等 120 秒，不再只看 LaunchServices 的 `is running`）后在约 100 秒的重开窗口内交替按应用包路径（`.app`）与 bundle id 反复重开并轮询确认 DSH 已启动（每次 25 秒、最多 4 次，LaunchServices 可能把 `open` 交给正在退出的实例，短窗口内重开会被单实例锁挡回；重试仍起不来时报 `open-failed` 并提示手动启动），Windows 与 Linux 先请求退出、超过宽限期仍存活则强制结束 DSH 主进程再重新打开（强杀前会复查是否又有任务在运行，macOS 在请求退出前也会先复查），重开后同样轮询确认应用真的已启动，起不来时报 `open-failed` 并提示手动启动 DSH（Linux AppImage 重开时暂不做进程探测：每次启动的挂载目录都不同，按已启动继续，并在 easydsh-restart.log 记录本次启动状态无法确认）（旧进程还在但探测读不到时按失败处理，不再拉起第二个实例）；手机、平板与电脑经 Cloudflare Access 远程访问同样可用；有运行中任务或定时提醒时保持当前状态并提示，更新失败时不会重启 DSH；上一次重启的结果会保留在 `easydsh-restart-last.json`（本地 `0o600`），失败原因在下次打开该页时直接显示；若上一次重启在中间被中断（没有结束时间），同样会提示未完成，日志写入 `easydsh-restart.log`。
- **开始使用**：按 [前置准备手册](preparation-guide.md) 准备域名、API Token 与本机 `cloudflared`，再从下方入口打开 EasyDSH 包详情页的「设置」页签完成配置。

![EasyDSH 配置入口：在 EasyDSH 包详情页的「设置」页签中填写公网主机名与 Cloudflare API Token](config-entry.svg)

## 安装 / 更新 / 卸载 / 重启

```sh
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
dsh plugin --profile desktop exec easydsh-restart
```

四条命令分别完成首次安装、更新、完全卸载与重启 DSH。重启命令支持 macOS / Windows / Linux：macOS 请求 DSH 优雅退出，随后按**进程真实退出**判定（不再只看 LaunchServices 的 `is running`；该视图在应用刚开始终止时就变 false，而进程实测还会拆解一分钟以上，日志会记录「旧进程在 N 秒后退出」），最多等 120 秒；确认退出后在约 100 秒的重开窗口内交替按应用包路径（`.app`）与 bundle id 反复重开，并轮询确认 DSH 真的已启动才算成功（每次 25 秒、最多 4 次，每次失败都会在日志里记下单实例锁当前被哪个进程持有；旧实例刚退出时 LaunchServices 可能把 `open` 交给正在退出的实例，短窗口重开会因单实例锁静默失败；重试仍起不来时报 `open-failed` 并提示手动启动 DSH（Linux AppImage 重开时暂不做进程探测：每次启动的挂载目录都不同，按已启动继续，并在 easydsh-restart.log 记录本次启动状态无法确认））；Windows 与 Linux 先请求 DSH 退出，超过宽限期仍存活则强制结束 DSH 主进程（强杀前会复查是否又有任务在运行），确认旧进程退出后重新打开，并同样轮询确认应用真的已启动：起不来时报 `open-failed` 并提示手动启动 DSH（Linux AppImage 重开时暂不做进程探测：每次启动的挂载目录都不同，按已启动继续，并在 easydsh-restart.log 记录本次启动状态无法确认），旧进程还在但探测读不到时按失败处理，不再拉起第二个实例；DSH 有运行中任务或定时提醒时会保持当前状态并提示；上一次重启的结果保留在 profile 目录的 `easydsh-restart-last.json`（本地 `0o600`），失败原因在下次打开「重启与更新」页时直接显示，也可查同目录的 `easydsh-restart.log`；macOS 首次使用需在 系统设置 → 隐私与安全性 → 自动化 中允许当前终端控制「DeepSeek Harness」。其余命令执行后重启 DSH，新会话生效。

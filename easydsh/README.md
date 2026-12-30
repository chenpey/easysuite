# EasyDSH 远程访问

当前版本：`0.13.1`

**在外也能连上自己的 DSH。** EasyDSH 是一个独立的 DSH 插件：把本机 DSH Web UI 经 Cloudflare Tunnel + Access 发布到一个固定 HTTPS 域名，手机、平板或另一台电脑打开浏览器、登录后即可进入自己的 DSH——无需开放入站端口，也不用记随 DSH 启动变化的本地端口。

> 环境要求：DeepSeek Harness `>=0.3.0-rc.4`、Node.js `>=22.19.0`。另需自备 Cloudflare 托管域名、最小权限 User API Token 与本机 `cloudflared`，准备步骤见 [前置准备手册](docs/preparation-guide.md)。

## 安装 / 更新 / 卸载 / 重启

以下四条命令均由 `dsh plugin` 封装；除重启命令外，执行后需重启 DSH，新会话生效：

```sh
# 安装
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"

# 更新
dsh plugin --profile desktop exec easydsh-update

# 完全卸载（默认 --check 预览，加 --apply 执行）
dsh plugin --profile desktop exec easydsh-uninstall --apply

# 重启 DSH（macOS 优雅退出并确认重新打开成功；Windows / Linux 超时后强制结束主进程再重开；强杀前复查是否又有任务在运行）
dsh plugin --profile desktop exec easydsh-restart
```

- **升级旧版本**：从 0.9.1 及更早版本升级时，先重新执行一次安装命令装好 `easydsh-update`、`easydsh-uninstall` 与 `easydsh-restart`，再使用它们更新、卸载或重启。
- **重启 DSH**：`easydsh-restart` 支持 macOS / Windows / Linux：macOS 请求 DSH 优雅退出，确认旧进程按进程真实退出（不再只看 LaunchServices 的 `is running`，最多等 120 秒）之后，在约 100 秒的重开窗口内交替按应用包路径（`.app`）与 bundle id 反复重开（每次 25 秒、最多 4 次，因为 LaunchServices 可能把 `open` 交给正在退出的实例，短窗口内的重开会因单实例锁被静默挡回），并轮询确认 DSH 真的已启动才算成功（重试仍起不来时报 `open-failed` 并提示手动启动 DSH（Linux AppImage 重开时暂不做进程探测：每次启动的挂载目录都不同，按已启动继续，并在 easydsh-restart.log 记录本次启动状态无法确认），不会假报成功）；Windows 与 Linux 先请求 DSH 退出，超过宽限期仍存活则强制结束 DSH 主进程（强杀前会复查是否又有任务在运行），确认旧进程退出后重新打开，并同样轮询确认应用真的已启动：起不来时报 `open-failed` 并提示手动启动 DSH（Linux AppImage 重开时暂不做进程探测：每次启动的挂载目录都不同，按已启动继续，并在 easydsh-restart.log 记录本次启动状态无法确认），旧进程还在但探测读不到时按失败处理，不再拉起第二个实例；DSH 有运行中任务或定时提醒时会保持当前状态并提示；上一次重启的结果会保留在 profile 目录的 `easydsh-restart-last.json`（本地文件权限 `0o600`），下次打开「重启与更新」页会直接显示失败原因；若上一次重启在中间被中断（没有结束时间），同样提示未完成；过程日志见同目录的 `easydsh-restart.log`。macOS 首次使用需在 系统设置 → 隐私与安全性 → 自动化 中允许当前终端控制「DeepSeek Harness」。
- **更新提醒**：打开 EasyDSH 包详情页的「设置」页签时，后台比对 GitHub 上 `easydsh/package.json` 的版本，有新版本时在该页签顶部显示横幅（页签内容滚动时固定在 DSH 顶栏下方）；只提醒、不自动更新，检查失败或离线时静默。
- **干净卸载**：`easydsh-uninstall` 默认只打印清理计划（`--check`，不发网络请求、不改文件），加 `--apply` 才执行，一次清理：已保存主机名对应的受管 Access 应用、DNS CNAME 与 ingress 规则（共享 Tunnel 保留），`cordis.patch.yml` 配置行与插件记录的 `connection.trustedHosts`，两个 DSH Credentials Token，构建许可与状态记录，依赖副本与 `dsh.profile.bundles` 条目。
- **卸载边界**：其它配置行与注释、本机 `cloudflared`、pnpm 共享缓存均不动；云端清理需 `CLOUDFLARE_API_TOKEN`（缺失时可加 `--skip-cloud` 仅清本地），失败时不改动任何本地文件与凭据；Access 应用无法确认归属时会保留并提示到 Cloudflare Zero Trust 手动处理。
- 建议先退出 DSH Desktop 再卸载（或卸载后立即用 `easydsh-restart` 重启），避免运行中的配置写入与卸载同时发生。

## 核心特性

- **随处连接 DSH**：一个固定 HTTPS 域名访问本机 DSH，电脑、手机、平板浏览器通用；隧道由本机 `cloudflared` 主动向外建立，无需开放入站端口。
- **一键配置**：填写公网主机名与 Cloudflare API Token，自动创建或复用 Access 应用、Allow 策略、共享 Tunnel、ingress 规则与 DNS CNAME，并自动保存启用。
- **端口自动同步**：DSH Desktop 每次启动绑定新的回环端口时，自动把共享 Tunnel 对应主机名的 ingress 指向当前 DSH 地址，重启后也能直接访问。
- **只有你能进**：在 Host 进程内完成 Cloudflare Access JWT / JWKS 校验、允许身份过滤（完整邮箱、`@域名`、`sub:<subject>`）与 `owner` 会话建立。
- **凭据安全管理**：Cloudflare API Token 与 Tunnel Token 保存在 DSH Credentials（`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_TUNNEL_TOKEN`），不写入明文配置、不回显、不记日志。
- **专属设置页**：在 DSH Plugins 里打开 EasyDSH 包详情页的「设置」页签，查看状态、允许身份、端口同步与清理选项；经公网访问时自动启用只读保护。
- **DSH 设置页一键更新并重启**：在 **DSH 设置页 → 重启与更新** 独立页面，点「仅重启」直接重启 DSH；每个你安装的自写插件（`github:chenpey/...`）各有一行「更新并重启」，也可以点「全部更新并重启」一次性更新全部自写插件；每个插件行还会同时显示 GitHub 上游最新版本（读取仓库公开的 `package.json`）：有新版本时高亮为「可更新到 x.y.z」并在列表上方汇总「N 个自写插件可更新」，已是最新时显示「已是最新 x.y.z」；这只是提醒、不会自动更新，离线或读取失败时保持静默、只显示已安装版本；支持 macOS / Windows / Linux：macOS 请求 DSH 优雅退出、确认退出后按进程真实退出（不再只看 LaunchServices 的 `is running`，最多等 120 秒），再在约 100 秒的重开窗口内交替按应用包路径（`.app`）与 bundle id 反复重开并轮询确认 DSH 已启动（每次 25 秒、最多 4 次；LaunchServices 可能把 `open` 交给正在退出的实例，短窗口重开会因单实例锁静默失败；重试仍起不来时报 `open-failed` 并提示手动启动），Windows 与 Linux 先请求退出、超过宽限期仍存活则强制结束 DSH 主进程再重新打开（强杀前会复查是否又有任务在运行，macOS 在请求退出前也会先复查），重开后同样轮询确认应用真的已启动，起不来时报 `open-failed` 并提示手动启动 DSH（Linux AppImage 重开时暂不做进程探测：每次启动的挂载目录都不同，按已启动继续，并在 easydsh-restart.log 记录本次启动状态无法确认）（旧进程还在但探测读不到时按失败处理，不再拉起第二个实例）；手机、平板与电脑经 Cloudflare Access 远程访问同样可用；有运行中任务或定时提醒时保持当前状态并提示；更新失败时不会重启 DSH；上一次重启未完成时，下次打开该页会在列表上方直接显示失败原因（记录在 profile 目录的 `easydsh-restart-last.json`，本地 `0o600`），过程日志写入同目录的 `easydsh-restart.log`。
- **浏览器输入框换行按钮**：在浏览器里使用 DSH 时，输入框右侧（模型入口与蓝色发送键之间）多一个 32px 的 `↵` 圆钮，点一下在草稿光标处插入一个换行而不发送——手机软键盘的「换行」被 DSH 当作 Enter 直接发送时很好用（DSH 桌面客户端不显示该按钮，物理键盘 Shift+Enter 照旧换行）。
- **会话菜单永久删除**：在会话右键菜单新增红色「删除会话」，二次确认后永久删除该会话及其子代理/侧边对话历史，不可恢复，删除成功后自动刷新侧边栏列表；手机、平板与电脑浏览器经 Cloudflare Access 远程访问同样可用，适用于 DSH JSONL 会话存储下的未活跃会话；若会话仍在本次 DSH 运行中被占用，请重启 DSH 后再删除。
- **平滑兼容与可控清理**：支持复用已有 Access 应用、共享 Tunnel 与 DNS 记录；保存与清理内置校验、幂等复用、补偿回滚与精确归属检查，共享 Tunnel 始终保持可用。

完整功能与运维说明见 [远程访问说明](docs/remote-access.md)。

## 怎么用

### 1. 准备 Cloudflare 与本机环境

按 [前置准备手册](docs/preparation-guide.md) 准备 Cloudflare 托管域名、最小权限 User API Token 与本机 `cloudflared`。

### 2. 启用与一键配置

在 **Plugins → EasyDSH** 的包详情页打开 **「设置」** 页签，填写公网主机名与 Cloudflare API Token，点击 **自动配置并启用**（云端资源与 `connection.trustedHosts` 一并配好），然后打开 `https://<你的公网主机名>`，经 Cloudflare Access 登录即可进入 DSH。

![EasyDSH 配置入口：在 EasyDSH 包详情页的「设置」页签中填写公网主机名与 Cloudflare API Token](docs/config-entry.svg)

- 允许身份留空时，新建策略默认放行 Cloudflare 账号邮箱，也可以在设置页填入完整邮箱、`@域名` 或 `sub:<subject>`。
- 公网主机名留空时，Token 可访问唯一 Zone 的情况下自动使用 `dsh.<该 Zone>`。
- 经 Cloudflare 公网访问设置页时自动只读；在本机 DSH 页面即可完成全部配置。

### 3. 日常管理

- **暂停访问**：在设置页点击「停用」暂停远程访问（已保存的凭据与 Cloudflare 资源保持不动）；需要恢复时再次点击「自动配置并启用」。
- **轮换已保存的凭据**：在设置页填写新的 Cloudflare API Token，再点击「自动配置并启用」覆盖已保存的凭据。
- **停用并清理**：停用远程访问、清除本地保存的凭据，并精确删除已保存主机名对应的受管 Access 应用、匹配的 DNS CNAME 与 ingress 规则（共享 Tunnel 持续保留）；此操作不可恢复。
- **重启与更新**：在 **DSH 设置页 → 重启与更新** 独立页面中，点「仅重启」直接重启 DSH；每个你安装的自写插件（`github:chenpey/...`）各有一行「更新并重启」，或点「全部更新并重启」一次性更新全部自写插件；每个插件行还会显示 GitHub 上游最新版本（读取仓库公开的 `package.json`）：有新版本时高亮为「可更新到 x.y.z」并在列表上方汇总「N 个自写插件可更新」，已是最新时显示「已是最新 x.y.z」；这只是提醒、不会自动更新，离线或读取失败时保持静默、只显示已安装版本；支持 macOS / Windows / Linux：macOS 请求 DSH 优雅退出、确认退出后按进程真实退出（不再只看 LaunchServices 的 `is running`，最多等 120 秒），再在约 100 秒的重开窗口内交替按应用包路径（`.app`）与 bundle id 反复重开并轮询确认 DSH 已启动（每次 25 秒、最多 4 次；LaunchServices 可能把 `open` 交给正在退出的实例，短窗口重开会因单实例锁静默失败；重试仍起不来时报 `open-failed` 并提示手动启动），Windows 与 Linux 先请求退出、超过宽限期仍存活则强制结束 DSH 主进程再重新打开（强杀前会复查是否又有任务在运行，macOS 在请求退出前也会先复查），重开后同样轮询确认应用真的已启动，起不来时报 `open-failed` 并提示手动启动 DSH（Linux AppImage 重开时暂不做进程探测：每次启动的挂载目录都不同，按已启动继续，并在 easydsh-restart.log 记录本次启动状态无法确认）（旧进程还在但探测读不到时按失败处理，不再拉起第二个实例）；手机、平板与电脑经 Cloudflare Access 远程访问同样可用；有运行中任务或定时提醒时保持当前状态并提示；更新失败时不会重启 DSH；上一次重启未完成时，下次打开该页会在列表上方直接显示失败原因（记录在 profile 目录的 `easydsh-restart-last.json`，本地 `0o600`），日志写入同目录的 `easydsh-restart.log`。

## 本地开发与验证

```sh
npm ci --ignore-scripts   # 安装锁定构建工具链（esbuild / schemastery）
npm run build             # 重新生成 dist/index.js、dist/admin.js、dist/client.js、dist/cloudflare.js
npm run check:dist        # 校验预构建产物与 src 完全一致
npm test                  # 单元测试（含生命周期命令行封装）
```

源码在 `src/`，`dist/` 是随仓库提交的发布产物。修改源码后运行 `npm run build` 并提交 `dist/`。`dist` 文件头保持稳定，不内嵌版本号；在 easysuite 根目录执行 `node scripts/version.mjs bump easydsh <kind>` 即可同步版本号到包清单、锁文件、README 与版本总表。

## 许可

本项目采用 **MIT + No Capture License (MITNC-1.1)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`），Source-Available（非 OSI 开源），详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

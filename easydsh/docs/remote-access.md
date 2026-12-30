# EasyDSH · 功能与运维说明

EasyDSH 是一个用来远程连接 DSH 的插件：把本机 DSH Web UI 发布到固定 HTTPS 域名，让你在手机、平板或另一台电脑的浏览器里，经 Cloudflare Access 登录后直接使用自己的 DSH。连接由本机 `cloudflared` 主动向外建立，无需开放入站端口，也不受 DSH 本地端口变化影响。浏览器经 Access 登录后，插件在 DSH Host 进程内完成身份验证并建立 `owner` 会话。

## 功能概览

- **随处连接 DSH**：固定 HTTPS 域名供手机、平板与其它电脑的浏览器访问；DSH 每次启动绑定新的回环端口时自动同步 Tunnel ingress。
- **Host 内身份验证**：校验 Cloudflare Access JWT / JWKS、issuer、audience、有效期与允许时钟偏差（0–120 秒），支持未知 `kid` 的平滑刷新与 JWKS 公钥缓存。验证通过且命中允许身份后建立 DSH `owner` Peer。
- **身份允许列表**：`allowedIdentities` 支持完整邮箱、`@域名` 与 `sub:<subject>`；留空时接受该 Access 应用允许的全部登录用户。一键托管策略支持完整邮箱与 `@域名`。
- **可信回环连接**：适配 DSH webServer 的明文回环 HTTP 监听，由 Cloudflare 边缘终止 TLS；支持 `localhost`、`*.localhost`、`127.0.0.0/8` 与 `::1`。
- **顺畅的登录回跳**：Access 登录完成回到公网主机名时，插件自动完成一次同源刷新再进入 DSH，并用瞬态安全 Cookie 保持流程幂等。
- **安全的进程与凭据**：`cloudflared` 以 Token 模式启动并带 `--no-autoupdate`；环境变量按白名单清理。Cloudflare API Token 与 Tunnel Token 由 DSH Credentials 托管，仅驻留内存与凭据存储。
- **浏览器输入框换行按钮**：客户端注册进 DSH 的会话级 list slot `conversation.input.right`（`id: easydsh-newline`、`order: 90`，以 `order: 1` 排在模型入口之后、发送键之前）：32px 圆钮（`↵` 图标，`aria-label`/`title`「插入换行」，`onMouseDown` 阻止默认以保住编辑器焦点），点击时解析当前会话的 composer shell 并调用 `shell.paste('\n')` 在草稿光标处插入恰好 1 个换行，随后 `shell.focus()` 归还焦点，**从不调用 `submit`**；`draftInitializationBlocked()`（只读/发送中）或 `sessionAcceptsInsertion() === false`（会话已移除或不可续聊）时不粘贴并经 `shell.notify('error', …)` 提示，宿主旧版 shell 缺 `paste` 方法时给出错误提示而非静默无反应。仅 Web 端渲染：以 DSH 桌面探测 `!('dshDesktop' in globalThis)` 判定，DSH Desktop（Electron）返回 `null` 不显示该按钮。
- **会话菜单永久删除**：客户端以等待 `contextMenus` 的子插件注册 `session` 菜单贡献（`id: easydsh.session.delete`、`order: 700`、`danger`/`afterContent`/`separatorBefore`、图标键 `workspace.delete`），在会话右键菜单「归档会话」下方提供红色「删除会话」；点击后经 `window.confirm` 二次确认，再调用宿主 `POST /easydsh/api/sessions/delete`，由 DSH `workspaceRegistry.deleteSession` 永久删除该会话及其子代理/侧边对话（不可恢复），成功后立即调用 DSH 公开方法 `sessions.refresh()` 同步侧边栏列表。端点沿用 owner-only 鉴权，经 Cloudflare Access 登录的远程 owner 在手机、平板与电脑浏览器上同样可用；菜单对运行中会话置灰、对空白占位行、子代理/侧边会话与只读访客隐藏，删除失败按服务端错误码经 `contextMenus.notify` 给出中英文提示。适用于 DSH JSONL 会话存储且会话未被当前 DSH 进程占用的场景（被占用时重启 DSH 后再试）；宿主缺少 `contextMenus` 时子插件保持等待，设置页与输入框换行按钮照常工作。

## 一键配置

在 EasyDSH 包详情页的「设置」页签填入公网主机名与 Cloudflare API Token，点击 **自动配置并启用**，插件会自动完成全部云端与本地配置：

1. 校验 Token 并解析目标 Zone、Account 与 Zero Trust 团队域。
2. 查找或创建单主机 `self_hosted` Access 应用与 Allow 策略。
3. 查找或创建共享 Tunnel，并将对应主机名的 ingress 指向当前 DSH 回环地址。
4. 查找或创建指向 Tunnel 的 DNS CNAME。
5. 将公网主机名加入 `connection.trustedHosts`，保存配置与凭据并启用远程访问。

配置细节：

- **统一命名**：新建资源使用 Access 应用 `EasyDSH <主机名>`、策略 `EasyDSH allow` 与共享 Tunnel `easydsh`。
- **资源复用**：已存在的同主机名 Access 应用、共享 Tunnel 与匹配 CNAME 可以直接复用；支持平滑接管既有 EasyDSH 部署资源。
- **默认子域名**：公网主机名留空时，Token 可访问唯一 Zone 即自动使用 `dsh.<该 Zone>`。
- **默认允许身份**：允许身份留空时，自动使用 Cloudflare 账号邮箱创建 Allow 策略，也可以在设置页填写允许身份后重新一键配置。
- **端口自动同步**：启用后每次 DSH 启动并绑定新的回环端口，插件会在启动 `cloudflared` 前自动把共享 Tunnel 中对应主机名的 ingress `service` 更新为当前 `webServer.getOrigin()`，同时保留其他主机名、路径规则、`originRequest` 与 catch-all 规则。
- **设置页保护**：经 Cloudflare 公网域名或非回环地址打开设置页时自动进入只读模式；本机 DSH 页面拥有完整配置能力。

## 日常管理

- **暂停与恢复**：在设置页点击「停用」即可暂停远程访问（已保存的凭据与 Cloudflare 资源保持不动）；需要恢复时重新点击 **自动配置并启用** 即可。
- **更新凭据**：在「一键配置」粘贴新的 Cloudflare API Token 或重新填写公网主机名，再次点击 **自动配置并启用** 即可完成更新；轮换或更换 API Token 时直接填写新的 Token 再点击 **自动配置并启用**，无需先清除。
- **清除已保存的凭据**：Tunnel Token 与 Cloudflare API Token 均不提供单独清除；需要更换云凭据时点击 **自动配置并启用** 覆盖已保存的凭据，需要清除本地保存的凭据请使用「停用并清理」。
- **停用并清理**：点击「停用并清理」会停用远程访问、清除本地保存的 Tunnel Token 与 API Token，并始终删除已保存主机名对应的受管单主机 Access 应用、指向当前共享 Tunnel 的同名 CNAME 以及该主机名的无路径 ingress 规则；共享 Tunnel 持续保留，其他主机名、路径规则与 catch-all 规则原样保留，此操作不可恢复。
- **精确的归属管理**：插件在 `managedAccessAppId` 中记录自己创建或接管的 Access 应用，在 `managedTrustedHosts` 中记录自动加入的 `connection.trustedHosts` 条目。停用、清理或更换主机名时，只释放自己管理的条目，外部配置保持原样。
- **设置页生命周期**：停用、停用并清理或一键配置会自动重载主插件并应用最新配置。
- **更新提醒**：EasyDSH 包详情页「设置」页签顶部显示更新横幅（页签内容滚动时固定在 DSH 顶栏下方；窄屏紧凑布局下随内容滚动），数据由 `GET /easydsh/api/update` 提供（owner-only）；Host 进程内把已安装版本与 GitHub 上 `easydsh/package.json` 的版本比对，结果缓存 1 分钟（成功与失败一致），有新版本时提示在终端运行 `easydsh-update`。只提醒、不自动更新，检查失败或离线时静默。
- **重启 DSH**：安装后自带 `easydsh-restart` 命令（`dsh plugin --profile desktop exec easydsh-restart`），支持 macOS / Windows / Linux：macOS 请求 DSH 优雅退出，确认旧进程退出后按进程真实退出（最多等 120 秒，不再只看 LaunchServices 的 `is running`；日志会记下「旧进程在 N 秒后退出」）后在约 100 秒的重开窗口内交替按应用包路径（`.app`）与 bundle id 反复重开，并轮询确认 DSH 真的已启动才算成功（每次 25 秒、最多 4 次，LaunchServices 可能把 `open` 交给正在退出的实例，短窗口重开会因单实例锁静默挡回；重试仍起不来时报 `open-failed` 并提示手动启动 DSH（Linux AppImage 重开时暂不做进程探测：每次启动的挂载目录都不同，按已启动继续，并在 easydsh-restart.log 记录本次启动状态无法确认））；Windows 与 Linux 先请求退出，超过宽限期仍存活则强制结束 DSH 主进程（强杀前会复查是否又有任务在运行），确认旧进程退出后重新打开，重开后同样轮询确认应用真的已启动：起不来时报 `open-failed` 并提示手动启动 DSH（Linux AppImage 重开时暂不做进程探测：每次启动的挂载目录都不同，按已启动继续，并在 easydsh-restart.log 记录本次启动状态无法确认），旧进程还在但探测读不到时按失败处理，不再拉起第二个实例；DSH 有运行中任务或定时提醒时会保持当前状态并提示；上一次重启的结果保留在 profile 目录的 `easydsh-restart-last.json`（本地 `0o600`），失败原因在下次打开「重启与更新」页时直接显示（若上一次重启在中间被中断、没有结束时间，同样提示未完成；`finishedAt` 缺省即表示中断），也可查同目录的 `easydsh-restart.log`；macOS 首次使用需在 系统设置 → 隐私与安全性 → 自动化 中允许当前终端控制「DeepSeek Harness」。
- **重启与更新页面**：在 **DSH 设置页 → 重启与更新** 独立页面（客户端注册 `settings.section` 槽，`id: easydsh-maintenance`、`order: 90`）提供三类操作：「仅重启」与任何插件无关；每个你安装的自写插件（profile 依赖中 `github:chenpey/...`）各一行「更新并重启」；「全部更新并重启」一次性更新全部自写插件。每个插件行还会显示 GitHub 上游最新版本：页面渲染完成后在后台请求一次 owner-only 的 `GET /easydsh/api/package-updates`，由 Host 读取各插件所属仓库公开的 `package.json`（`github:chenpey/<repo>[#<ref>][&path:/<dir>]` 映射到 `raw.githubusercontent.com`，结果约缓存 1 分钟，成功与失败一致），有新版本时该行高亮为「可更新到 x.y.z」并在列表上方汇总「N 个自写插件可更新」，已是最新时显示「已是最新 x.y.z」；这只是提醒、不会自动更新，检查失败、离线或响应异常时保持静默，只显示已安装版本。页面进入时读取 owner-only 的 `GET /easydsh/api/maintenance`（`platformCanRestart`、当前 `bootId`、本 boot 的 `restart` 状态、上一次重启结果 `lastRestart` 与可更新插件列表）。所有操作均先经 `window.confirm` 二次确认（更新操作在确认文案中列出要更新的插件或「全部」），再调用 owner-only 的 `POST /easydsh/api/restart`：body 为 `{ "mode": "restart" }`、`{ "mode": "update-and-restart", "name": "<插件名>" }` 或 `{ "mode": "update-and-restart", "all": true }`，成功返回 202 与 `status`、`packages`、`bootId` 与日志文件名 `easydsh-restart.log`；错误码按 `invalid-mode`、`invalid-package`、`unsupported-platform`、`restart-in-progress`、`dsh-busy`、`busy-unknown`、`update-unavailable`、`restart-spawn-failed` 映射为本地化提示。支持 macOS / Windows / Linux（宿主返回 `platformCanRestart: false` 时页面禁用全部按钮并提示在当前机器上手动退出并重新打开 DSH）；手机、平板与电脑经 Cloudflare Access 远程访问同样可用（与 `POST /sessions/delete` 同口径，不因公网只读而禁用）；有运行中任务、定时提醒或无法确认 DSH 是否空闲时保持当前状态并分别返回 409 `dsh-busy`、`busy-unknown`，界面不进入轮询；`update-and-restart` 由分离助手 `easydsh-restart.mjs` 用随 DSH 安装的 pnpm 在 profile 目录执行更新后再重启，更新失败时不会退出或重新打开 DSH；macOS 重开时 `open` 返回 0 不算成功（旧实例仍存活时 LaunchServices 会把请求交给正在退出的实例，新实例又会被单实例锁挡回并静默退出）：助手先按宿主导入的 app 主进程 pid 轮询，直到**内核确认进程真的消失**（墙钟最多 120 秒，不再只信 `is running`；日志写入「旧进程在 N 秒后退出」），再在约 100 秒的重开窗口内交替按应用包路径（`.app`）与 bundle id 反复尝试（每次 `open` 后用 `osascript` 轮询 250ms × 100 = 25 秒并按墙钟截断，最多 4 次，单次失败日志会写下单实例锁当前持有进程的 pid），确认 DSH 已启动才报成功（重复 `open` 不会产生双实例，DSH 自身的单实例锁会把后启动的实例挡回去）；单次探测读不到时在该次窗口内继续重试，窗口结束仍无法确认则不再重试，写 `open-failed` 并提示检查或手动启动 DSH；重试仍起不来时同样写 `open-failed`，不会把失败报成已重新启动；成功后还会 `activate` 应用以把窗口带到前台（激活失败只记日志、不改变结果）；Windows 与 Linux 重开同样验证应用真的起来了：先请求 DSH 退出（超过宽限期仍有主进程存活且复查确认没有任务后再强制结束父进程），随后重新打开并轮询确认应用已启动，确认不了就在窗口内重试，仍失败则写 `open-failed` 并提示手动启动 DSH；旧进程还在但探测读不到时同样按失败处理，不会再拉起一个实例，以免双实例；宿主持有重启锁期间每 5 秒把忙状态写入 profile 目录的 `easydsh-restart-busy.json`（固定字段 `bootId`、`state`、`at`），助手在请求 DSH 退出前与强制结束前各复查一次，状态不是 `idle`、超过 30 秒未刷新或文件不可读时放弃本次退出与重启并返回 `busy-again`（界面复用「有运行中任务或定时提醒」的提示）；助手阶段写入 profile 目录的 `easydsh-restart-status.json`（固定字段 `bootId`、`phase`、`code`），页面每 2.5 秒（单次 5 秒超时）轮询 `GET /easydsh/api/config`，按 `bootId` 变化判断新进程已启动并只刷新页面一次，遇到 `restart.phase === "failed"` 立即停止等待并显示原因；日志写入 `easydsh-restart.log`。**上一次重启结果保留**：助手/宿主把每次重启的最终结果写入 profile 目录的 `easydsh-restart-last.json`（本地文件权限 `0o600`），字段为 `phase`（`done`/`failed`/`updating`/`restarting`）、`code`（`update-failed`、`pnpm-missing`、`automation-denied`、`quit-timeout`、`open-failed`、`busy-again`、`unknown`）、`startedAt` 与 `finishedAt`，`GET /easydsh/api/maintenance` 以 `lastRestart` 返回（没有历史时为 `null`）；因此重启失败后即使 DSH 没起来、换了新进程，下次打开「重启与更新」页也会在列表上方直接看到 `上一次重启未完成（原因）` 的错误提示（原因复用上面的失败码映射文案，并提示可重试与查看 `easydsh-restart.log`），`phase` 为 `done` 或没有历史时不显示任何提示；宿主未返回该字段或字段缺失、类型不对时按「没有历史」处理，页面照常可用。详情也可直接查看 profile 目录的 `easydsh-restart.log`。

## 内部配置字段

- `credentialRevision`：保存或清除凭据时自动更新，用于触发插件重载。
- `managedAccessAppId`：由服务端记录受管 Access 应用 ID，用于精确归属管理。
- `managedTrustedHosts`：由服务端记录插件自动加入 `connection.trustedHosts` 的裸主机名。

以上字段由插件自动维护，存储在 DSH 持久配置中，不进入设置页表单。

## 相关文档

- [README](../README.md)：安装、更新、卸载与快速开始。
- [前置准备手册](preparation-guide.md)：Cloudflare 域名、API Token 权限与 `cloudflared` 安装。

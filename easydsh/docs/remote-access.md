# EasyDSH · 功能与运维说明

EasyDSH 是一个用来远程连接 DSH 的插件：把本机 DSH Web UI 发布到固定 HTTPS 域名，让你在手机、平板或另一台电脑的浏览器里，经 Cloudflare Access 登录后直接使用自己的 DSH。连接由本机 `cloudflared` 主动向外建立，无需开放入站端口，也不受 DSH 本地端口变化影响。浏览器经 Access 登录后，插件在 DSH Host 进程内完成身份验证并建立 `owner` 会话。

## 功能概览

- **随处连接 DSH**：固定 HTTPS 域名供手机、平板与其它电脑的浏览器访问；DSH 每次启动绑定新的回环端口时自动同步 Tunnel ingress。
- **Host 内身份验证**：校验 Cloudflare Access JWT / JWKS、issuer、audience、有效期与允许时钟偏差（0–120 秒），支持未知 `kid` 的平滑刷新与 JWKS 公钥缓存。验证通过且命中允许身份后建立 DSH `owner` Peer。
- **身份允许列表**：`allowedIdentities` 支持完整邮箱、`@域名` 与 `sub:<subject>`；留空时接受该 Access 应用允许的全部登录用户。一键托管策略支持完整邮箱与 `@域名`。
- **可信回环连接**：适配 DSH webServer 的明文回环 HTTP 监听，由 Cloudflare 边缘终止 TLS；支持 `localhost`、`*.localhost`、`127.0.0.0/8` 与 `::1`。
- **手机安装 PWA**：一键配置会自动为受管单主机 Access 应用补齐 DSH Web UI 的 PWA manifest 与图标静态资源（`/manifest.webmanifest`、`/icon-192.png`、`/icon-512.png`、`/icon-maskable-512.png`、`/apple-touch-icon.png`、`/favicon.svg`、`/favicon-dark.svg` 共 7 条公开路径覆盖），手机浏览器在未登录前也能拉取这些文件，因此可以直接「添加到主屏幕」或安装为 PWA；写入后自动读回核对，确认全部覆盖生效。
- **顺畅的登录回跳**：Access 登录完成回到公网主机名时，插件自动完成一次同源刷新再进入 DSH，并用瞬态安全 Cookie 保持流程幂等。
- **安全的进程与凭据**：`cloudflared` 以 Token 模式启动并带 `--no-autoupdate`；环境变量按白名单清理。Cloudflare API Token、Tunnel Token、VAPID 私钥（`EASYDSH_VAPID_PRIVATE_KEY`）与推送订阅记录（`easydsh-admin/push-subscriptions`）由 DSH Credentials 托管，仅驻留内存与凭据存储。
- **Web Push 推送通知**：`easydsh-admin` 常驻并注册精确匿名路由 `GET/HEAD /sw.js`（Service Worker 脚本内联提供，无 fetch 拦截、无离线缓存，`push` 必调 `showNotification` 以兼容 iOS，点击通知聚焦同源窗口或打开 `/`），同时在 `/easydsh/api/push/{status,subscribe,unsubscribe,test}` 提供 owner-only 且允许经 Cloudflare 公网访问的推送管理接口。推送在顶层任务满足三类条件之一时触发：**整个任务完成**（所有 turn、维护任务、子代理树、后台 job、goal 自动轮次与定时提醒均已结束并经 3 秒静默确认）、**任务中断或疑似卡住**（错误、输出触顶、pre-step 暂停、非用户主动取消、goal 阻塞，或模型路由持续重试达到卡住阈值）、**需要你做过程决策**（工具审批、用户提问、计划确认、模型主动暂停 goal）。中间 turn、流式进度、子代理与侧边对话内部事件、goal 自动续跑间隙、存在运行中后台 job 或定时提醒时的空闲、自动放行的审批、用户主动取消与离线修复/fork 标记保持静默。通知载荷 100% 自包含并加密（RFC 8291 `Content-Encoding: aes128gcm`，RFC 8292 VAPID ES256），锁屏文案只含固定摘要与清洗后的会话标题/工具名/问题摘要，不含会话 ID、凭据、文件路径、工具参数或原始错误信息；投递按 `TTL`/`Urgency`/`Topic` 聚合，404/410 自动清理失效订阅，429 按 `Retry-After` 重试，5xx 与超时按指数退避共尝试至多 3 次（含首次，即重试至多 2 次），成功与临时失败不写盘，诊断时间戳与最近错误码仅驻留内存。
- **浏览器输入框换行按钮**：客户端注册进 DSH 的会话级 list slot `conversation.input.right`（`id: easydsh-newline`、`order: 90`，以 `order: 1` 排在模型入口之后、发送键之前）：32px 圆钮（`↵` 图标，`aria-label`/`title`「插入换行」，`onMouseDown` 阻止默认以保住编辑器焦点），点击时解析当前会话的 composer shell 并调用 `shell.paste('\n')` 在草稿光标处插入恰好 1 个换行，随后 `shell.focus()` 归还焦点，**从不调用 `submit`**；`draftInitializationBlocked()`（只读/发送中）或 `sessionAcceptsInsertion() === false`（会话已移除或不可续聊）时不粘贴并经 `shell.notify('error', …)` 提示，宿主旧版 shell 缺 `paste` 方法时给出错误提示而非静默无反应。仅 Web 端渲染：以 DSH 桌面探测 `!('dshDesktop' in globalThis)` 判定，DSH Desktop（Electron）返回 `null` 不显示该按钮。
- **会话菜单永久删除**：客户端以等待 `contextMenus` 的子插件注册 `session` 菜单贡献（`id: easydsh.session.delete`、`order: 700`、`danger`/`afterContent`/`separatorBefore`、图标键 `workspace.delete`），在会话右键菜单「归档会话」下方提供红色「删除会话」；点击后经 `window.confirm` 二次确认，再调用宿主 `POST /easydsh/api/sessions/delete`，由 DSH `workspaceRegistry.deleteSession` 永久删除该会话及其子代理/侧边对话（不可恢复），成功后立即调用 DSH 公开方法 `sessions.refresh()` 同步侧边栏列表。端点沿用 owner-only 鉴权，经 Cloudflare Access 登录的远程 owner 在手机、平板与电脑浏览器上同样可用；菜单对运行中会话置灰、对空白占位行、子代理/侧边会话与只读访客隐藏，删除失败按服务端错误码经 `contextMenus.notify` 给出中英文提示。适用于 DSH JSONL 会话存储且会话未被当前 DSH 进程占用的场景（被占用时重启 DSH 后再试）；宿主缺少 `contextMenus` 时子插件保持等待，设置页与输入框换行按钮照常工作。

## 一键配置

在 EasyDSH 包详情页的「设置」页签填入公网主机名与 Cloudflare API Token，点击 **自动配置并启用**，插件会自动完成全部云端与本地配置：

1. 校验 Token 并解析目标 Zone、Account 与 Zero Trust 团队域。
2. 查找或创建单主机 `self_hosted` Access 应用与 Allow 策略，并为受管 Access 应用写入 PWA 静态资源的公开路径覆盖。
3. 查找或创建共享 Tunnel，并将对应主机名的 ingress 指向当前 DSH 回环地址。
4. 查找或创建指向 Tunnel 的 DNS CNAME。
5. 将公网主机名加入 `connection.trustedHosts`，保存配置与凭据并启用远程访问。

配置细节：

- **统一命名**：新建资源使用 Access 应用 `EasyDSH <主机名>`、策略 `EasyDSH allow` 与共享 Tunnel `easydsh`。
- **资源复用**：已存在的同主机名 Access 应用、共享 Tunnel 与匹配 CNAME 可以直接复用；一键配置按 `<前缀> <主机名>` 与 `<前缀> allow` 的命名识别本插件受管 Access 应用（前缀为单个不含空白的词），包括早期版本创建的同族命名应用，并自动纳管它们。
- **PWA 公开路径覆盖**：新建 Access 应用时直接写入 7 条 PWA 静态资源公开路径覆盖；复用按 `<前缀> <主机名>` 与 `<前缀> allow` 识别的受管单策略 Access 应用（含早期版本创建的同族命名应用）时按需补齐（你在 Cloudflare 控制台自行添加的既有覆盖项原样保留，已有全部路径时保持原样、不重写应用）；应用策略由你自定义或已改为 reusable 策略时保持原样并在设置页给出提示。覆盖写入后先校验 Allow 策略并在需要时自动恢复，再读回核对全部公开路径；覆盖项未能生效时远程访问照常启用，设置页会给出降级提示。
- **默认子域名**：公网主机名留空时，Token 可访问唯一 Zone 即自动使用 `dsh.<该 Zone>`。
- **默认允许身份**：允许身份留空时，自动使用 Cloudflare 账号邮箱创建 Allow 策略，也可以在设置页填写允许身份后重新一键配置。
- **端口自动同步**：启用后每次 DSH 启动并绑定新的回环端口，插件会在启动 `cloudflared` 前自动把共享 Tunnel 中对应主机名的 ingress `service` 更新为当前 `webServer.getOrigin()`，同时保留其他主机名、路径规则、`originRequest` 与 catch-all 规则。
- **设置页保护**：经 Cloudflare 公网域名或非回环地址打开设置页时自动进入只读模式；本机 DSH 页面拥有完整配置能力。

## 日常管理

- **暂停与恢复**：在设置页点击「停用」即可暂停远程访问（已保存的凭据与 Cloudflare 资源保持不动）；需要恢复时重新点击 **自动配置并启用** 即可。
- **更新凭据**：在「一键配置」粘贴新的 Cloudflare API Token 或重新填写公网主机名，再次点击 **自动配置并启用** 即可完成更新；轮换或更换 API Token 时直接填写新的 Token 再点击 **自动配置并启用**，无需先清除。
- **清除已保存的凭据**：Tunnel Token 与 Cloudflare API Token 均不提供单独清除；需要更换云凭据时点击 **自动配置并启用** 覆盖已保存的凭据，需要清除本地保存的凭据请使用「停用并清理」。
- **停用并清理**：点击「停用并清理」会停用远程访问、清除本地保存的 Tunnel Token 与 API Token，并始终删除已保存主机名对应的受管单主机 Access 应用、指向当前共享 Tunnel 的同名 CNAME 以及该主机名的无路径 ingress 规则；共享 Tunnel 持续保留，其他主机名、路径规则与 catch-all 规则原样保留，此操作不可恢复。VAPID 私钥与推送订阅记录保留到完全卸载时由 `easydsh-uninstall` 一并清理。
- **精确的归属管理**：插件在 `managedAccessAppId` 中记录自己创建或接管的 Access 应用，在 `managedTrustedHosts` 中记录自动加入的 `connection.trustedHosts` 条目。停用、清理或更换主机名时，只释放自己管理的条目，外部配置保持原样。
- **设置页生命周期**：停用、停用并清理或一键配置会自动重载主插件并应用最新配置。
- **推送通知订阅与测试**：在设置页「推送通知」区段（经 Cloudflare 公网访问时同样可操作，不受本机只读保护限制）按提示开启：通知授权只能在要接收通知的本机完成（浏览器弹窗与系统弹窗都需允许），无法从电脑端或其他设备代为开启，此前未允许通知的需先在系统设置里为浏览器（或已安装的 DSH 应用）重新开启通知；Android 在 Chrome 中打开本页（推荐先安装为 PWA 或「添加到主屏幕」再从桌面图标打开）点「开启本设备推送通知」并允许通知即可；iOS / iPadOS 16.4+ 需先用 Safari「分享 → 添加到主屏幕」并从主屏幕图标打开，页面会展示安装引导；点击「开启本设备推送通知」时先请求系统通知权限，再注册 `/sw.js` 并订阅推送，随后把订阅上报到 `POST /easydsh/api/push/subscribe`。已有订阅的 `applicationServerKey` 与服务端 VAPID 公钥不一致时会先自动退订再重新订阅；Cloudflare Access 会话过期导致 `register('/sw.js')` 失败时提示刷新页面重新登录后再试。多设备订阅统一保存在 `easydsh-admin/push-subscriptions`（最多 20 台，同一订阅地址覆盖更新），`GET /easydsh/api/push/status` 只返回设备 `id` 与推送服务 `host`，不回显完整 endpoint、密钥或 JWT；已订阅设备列表支持逐台移除，`POST /easydsh/api/push/test` 支持发送测试通知（5 秒频控）并返回投递/清理/失败计数。页面启动与回到前台（节流 10 分钟）时会在已授权状态下静默对账本地订阅：endpoint 变化会自动重新上报；iOS 17.x 偶发丢失本地订阅时会记录标记并在设置页提示重新点击开启。远程访问停用期间仍可退订；`EASYDSH_VAPID_PRIVATE_KEY` 首次在远程访问启用时自动生成并托管于 DSH Credentials，格式损坏时返回 `vapid-invalid` 并保持原值不变，避免既有订阅与新公钥不一致。`easydsh-uninstall` 在 `--check/--apply` 时会一并清理 `EASYDSH_VAPID_PRIVATE_KEY` 与 `easydsh-admin/push-subscriptions`，其余凭据条目与注释保持原样。
- **自写插件统一更新**：设置页「自写插件」区段由 `GET /easydsh/api/plugins` 提供数据（owner-only）：Host 进程只列出当前 profile `package.json` 依赖里来源为 `github:chenpey/...` 且已安装（`node_modules/<name>/package.json` 可读出版本）的插件（`@local/easydev` 由 EasyDev 自己的设置页独立管理更新与重启提示，清单与更新接口均不包含它），并把每个包的上游 `package.json` 版本比对结果一并返回，结果缓存 1 分钟（成功与失败一致，`?refresh=1` 强制刷新）；检查失败或离线时单个包静默显示为未知，不弹错误提示。逐行点击「更新」调用 `POST /easydsh/api/update`（请求体 `{"name":"<包名>"}`，`owner-only`）：Host 先按 npm 包名语法校验一次、再以当前 profile 的已安装自写插件清单校验归属，然后以 profile `package.json.lock` 与 `.plugin-manager/run.json` 护栏串行执行 `pnpm update <包名>`；安装版本变化时返回 `200`、`status: 'updated'` 与更新前后版本 `before` / `after`（版本未变时返回 `status: 'up-to-date'`）。一次只更新一个插件；DSH 正在运行任务、存在运行中/停止中的后台任务或定时提醒时，本次更新暂停并返回冲突说明；更新完成后该行提示需要重启 DSH 才生效，重启前该行仍显示原先的已安装版本，并提示该插件可能仍需按其说明执行同步步骤；页面不会刷新整页，`GET /easydsh/api/config` 也不再返回更新状态字段。
- **更新提醒与一键更新**：EasyDSH 包详情页「设置」页签顶部横幅（页签内容滚动时固定在 DSH 顶栏下方；窄屏紧凑布局下随内容滚动）承载 EasyDSH 自身的全部更新提示，数据由 `GET /easydsh/api/update` 提供（owner-only）：`current` 是运行中 DSH 进程启动时加载的版本（重启前界面上的版本号都按它显示），`installed` 是当前 DSH profile 磁盘上 `node_modules/easydsh/package.json` 的版本（profile 无法解析或读不到版本时回退到模块自身的 `package.json`），`hasUpdate` 以 `installed` 与 GitHub 上 `easydsh/package.json` 的版本比较，`restartRequired` 表示磁盘已装好新版本而当前 DSH 尚未加载（`installed` 大于 `current`）；结果缓存 1 分钟（成功与失败一致），`GET /easydsh/api/update?refresh=1`（`?refresh=true` 等价）跳过缓存强制重查，`POST /easydsh/api/update` 结束后立即失效该缓存，刷新页面会按磁盘现状重新检测；检查失败或离线时静默，但仍返回 `current` / `installed` / `restartRequired`，离线时也能提示待重启。横幅组成：`hasUpdate` 为真时显示新版本说明与右侧 **「直接更新」** 按钮，点击后调用 `POST /easydsh/api/update`，在 profile 目录异步执行 `pnpm update easydsh`，安装版本变化时返回 `200`、`status: 'updated'` 与更新前后版本 `before` / `after`（版本未变时返回 `status: 'up-to-date'`）；`POST` 成功（`updated` 或 `up-to-date`）后客户端立即再以 `GET /easydsh/api/update?refresh=1` 重查实时帧并按其渲染横幅：帧里有待重启或仍有上游新版本时按该帧提示（两者同时成立时同一横幅显示两行并保留「直接更新」），两者都没有时在同一横幅位置提示「插件已是最新版本，无需重复更新。」；这次重查失败（非 200、网络错误、响应无效或超时）时改用 `POST` 返回的 `after` 与运行中版本本地推导：`updated` 或 `after` 与运行中版本不同时提示「已安装版本 X，重启 DSH 生效。」，否则提示「插件已是最新版本，无需重复更新。」，并清除旧的更新横幅（`POST` 失败时不发起重查）；`restartRequired` 为真时横幅直接提示「已安装版本 X，重启 DSH 生效。」而不再提供「直接更新」；更新失败或请求超时时错误文案也显示在同一横幅内，横幅保留「直接更新」可继续重试。也可以在终端手动运行 `dsh plugin --profile desktop exec easydsh-update` 后重启 DSH。

## 内部配置字段

- `credentialRevision`：保存或清除凭据时自动更新，用于触发插件重载。
- `managedAccessAppId`：由服务端记录受管 Access 应用 ID，用于精确归属管理。
- `managedTrustedHosts`：由服务端记录插件自动加入 `connection.trustedHosts` 的裸主机名。

以上字段由插件自动维护，存储在 DSH 持久配置中，不进入设置页表单。

## 相关文档

- [README](../README.md)：安装、更新、卸载与快速开始。
- [前置准备手册](preparation-guide.md)：Cloudflare 域名、API Token 权限与 `cloudflared` 安装。

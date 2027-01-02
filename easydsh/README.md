# EasyDSH 远程访问

当前版本：`0.16.5`

**在外也能连上自己的 DSH。** EasyDSH 是一个独立的 DSH 插件：把本机 DSH Web UI 经 Cloudflare Tunnel + Access 发布到一个固定 HTTPS 域名，手机、平板或另一台电脑打开浏览器、登录后即可进入自己的 DSH——无需开放入站端口，也不用记随 DSH 启动变化的本地端口。

> 环境要求：DeepSeek Harness `>=0.3.0-rc.4`、Node.js `>=22.19.0`。另需自备 Cloudflare 托管域名、最小权限 User API Token 与本机 `cloudflared`，准备步骤见 [前置准备手册](docs/preparation-guide.md)。

## 安装 / 更新 / 卸载

以下三条命令均由 `dsh plugin` 封装，执行后需重启 DSH，新会话生效（日常更新也可以直接在插件设置页点击「直接更新」完成更新，更新后同样需要重启 DSH 才生效）：

```sh
# 安装
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"

# 更新
dsh plugin --profile desktop exec easydsh-update

# 完全卸载（默认 --check 预览，加 --apply 执行）
dsh plugin --profile desktop exec easydsh-uninstall --apply
```

- **升级旧版本**：从 0.9.1 及更早版本升级时，先重新执行一次安装命令装好 `easydsh-update` 与 `easydsh-uninstall`，再使用它们更新或卸载。
- **插件页一键更新**：打开 EasyDSH 包详情页的「设置」页签时，后台比对 GitHub 上 `easydsh/package.json` 的版本与磁盘已安装版本；有新版本时在设置页签顶部横幅提供「直接更新」按钮，点击后在后台执行更新，完成后在**同一横幅位置**提示「已安装版本 X，重启 DSH 生效。」；确实已是最新时同一位置提示「插件已是最新版本，无需重复更新。」；磁盘已更新而 DSH 尚未重启（包括重开页面）时，横幅直接提示「已安装版本 X，重启 DSH 生效。」而不再提供「直接更新」；检查失败或离线时不弹错误横幅（磁盘版本已比运行版本新时仍会提示待重启）。
- **干净卸载**：`easydsh-uninstall` 默认只打印清理计划（`--check`，不发网络请求、不改文件），加 `--apply` 才执行，一次清理：已保存主机名对应的受管 Access 应用、DNS CNAME 与 ingress 规则（共享 Tunnel 保留），`cordis.patch.yml` 配置行与插件记录的 `connection.trustedHosts`，DSH Credentials 中的 Tunnel Token、Cloudflare API Token、VAPID 私钥（`EASYDSH_VAPID_PRIVATE_KEY`）与推送订阅记录（`easydsh-admin/push-subscriptions`），构建许可与状态记录，依赖副本与 `dsh.profile.bundles` 条目。
- **卸载边界**：其它配置行与注释、本机 `cloudflared`、pnpm 共享缓存均不动；云端清理需 `CLOUDFLARE_API_TOKEN`（缺失时可加 `--skip-cloud` 仅清本地），失败时不改动任何本地文件与凭据；Access 应用无法确认归属时会保留并提示到 Cloudflare Zero Trust 手动处理。
- 建议先退出 DSH Desktop 再卸载，避免运行中的配置写入与卸载同时发生。

## 核心特性

- **固定域名与一键配置**：把本机 DSH Web UI 发布到固定 HTTPS 域名（无需开放入站端口），自动配置 Access、Tunnel、DNS 与 PWA 公开路径覆盖，并在每次启动时自动同步本地端口。
- **身份校验与凭据托管**：在 Host 进程内完成 Cloudflare Access JWT / JWKS 校验与允许身份过滤（邮箱、`@域名`、`sub:<subject>`）；API Token、Tunnel Token 与推送密钥均保存于 DSH Credentials，不写入明文配置或日志。
- **专属设置页与一键更新**：在 Plugins → EasyDSH「设置」页签管理状态与清理（经公网访问自动只读），顶部横幅支持一键更新 EasyDSH，「自写插件」区段可逐个更新 `github:chenpey/...` 已安装插件（`@local/easydev` 由其自身设置页管理）。
- **移动端与交互增强**：支持 Web Push 任务通知（仅在顶层任务完成、中断/疑似卡住或需决策时推送，iOS 16.4+ 需先添加到主屏幕）、浏览器输入框 `↵` 换行按钮与会话右键菜单永久删除。
- **资源复用与可控清理**：一键配置可复用既有 Access 应用、共享 Tunnel 与 DNS 记录（含同族命名受管应用）；停用清理按精确归属处理，共享 Tunnel 持续可用。

完整功能与运维说明见 [远程访问说明](docs/remote-access.md)。

## 怎么用

### 1. 准备 Cloudflare 与本机环境

按 [前置准备手册](docs/preparation-guide.md) 准备 Cloudflare 托管域名、最小权限 User API Token 与本机 `cloudflared`。

### 2. 启用与一键配置

在 **Plugins → EasyDSH** 的包详情页打开 **「设置」** 页签，填写公网主机名与 Cloudflare API Token，点击 **自动配置并启用**（云端资源与 `connection.trustedHosts` 一并配好），然后打开 `https://<你的公网主机名>`，经 Cloudflare Access 登录即可进入 DSH。

![EasyDSH 配置入口：在 EasyDSH 包详情页的「设置」页签中填写公网主机名与 Cloudflare API Token](docs/config-entry.svg)

- 允许身份留空时，新建策略默认放行 Cloudflare 账号邮箱，也可以在设置页填入完整邮箱、`@域名` 或 `sub:<subject>`。
- 一键配置会为受管 Access 应用自动配置 PWA 静态资源的公开路径覆盖（`/manifest.webmanifest`、图标与 favicon 共 7 条），手机浏览器在未登录前也能拉取这些文件，可直接添加到主屏幕或安装为 PWA；受管 Access 应用按 `<前缀> <主机名>` 与 `<前缀> allow`（前缀为单个不含空白的词）命名识别，包括早期版本创建的同族命名应用，一键配置会识别并纳管它们后写入 PWA 公开路径；写入后自动读回核对，覆盖项未能生效时在设置页提示且不影响远程访问。
- 公网主机名留空时，Token 可访问唯一 Zone 的情况下自动使用 `dsh.<该 Zone>`。
- 经 Cloudflare 公网访问设置页时自动只读；在本机 DSH 页面即可完成全部配置。

### 3. 日常管理

- **暂停访问**：在设置页点击「停用」暂停远程访问（已保存的凭据与 Cloudflare 资源保持不动）；需要恢复时再次点击「自动配置并启用」。
- **轮换已保存的凭据**：在设置页填写新的 Cloudflare API Token，再点击「自动配置并启用」覆盖已保存的凭据。
- **停用并清理**：停用远程访问、清除本地保存的凭据，并精确删除已保存主机名对应的受管 Access 应用、匹配的 DNS CNAME 与 ingress 规则（共享 Tunnel 持续保留）；此操作不可恢复。
- **插件内一键更新**：当插件设置页顶部横幅提示有新版本时，点击右侧「直接更新」即可在后台更新包；更新完成后在同一横幅位置提示「已安装版本 X，重启 DSH 生效。」，确实已是最新时同一位置提示「插件已是最新版本，无需重复更新。」；磁盘已更新而 DSH 尚未重启（含重开页面）时横幅直接提示「已安装版本 X，重启 DSH 生效。」而不再提供「直接更新」。
- **更新自写插件**：在设置页「自写插件」区段对某个插件点击「更新」，更新完成后会提示需重启 DSH 才生效，重启 DSH 前该行仍显示原先的已安装版本；该区段列出 profile 依赖里来源为 `github:chenpey/...` 的已安装插件（`@local/easydev` 由 EasyDev 设置页自行更新并提示重启 DSH），其它插件请在终端手动更新。
- **推送通知**：在设置页「推送通知」区段点击「开启本设备推送通知」并允许系统弹窗即可订阅本设备（Android 用 Chrome 打开本页即可，推荐先安装为 PWA 或添加到主屏幕后从桌面图标打开；iOS / iPadOS 16.4+ 请先用 Safari「分享 → 添加到主屏幕」，再从主屏幕图标打开本页面开启）；已订阅设备列表支持逐台移除与「发送测试通知」。点击「关闭本设备通知」会同时退订本地与服务器订阅。通知授权只能在要接收通知的本机完成（浏览器弹窗与系统弹窗都需允许），无法从电脑端或其他设备代为开启；此前未允许通知的需先在系统设置里为浏览器（或已安装的 DSH 应用）重新开启通知。VAPID 私钥（`EASYDSH_VAPID_PRIVATE_KEY`）与订阅列表（`easydsh-admin/push-subscriptions`）由 DSH Credentials 托管，仅在远程访问处于启用状态时生效；远程访问停用期间仍可退订与打开已安装的 PWA。Cloudflare Access 会话过期后，重新打开页面并登录，再点击「开启本设备推送通知」或刷新页面即可恢复订阅上报。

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

/* Browser half: the Cloudflare remote access settings page. Loaded through the DSH ModuleLoader. */
window.__ModuleLoader__.load({
  id: 'easydsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'easydsh'
    const API = 'easydsh/api/config'
    const PROVISION_API = 'easydsh/api/provision'
    const CLEANUP_API = 'easydsh/api/cleanup'
    const UPDATE_API = 'easydsh/api/update'
    const PLUGINS_API = 'easydsh/api/plugins'
    const DELETE_SESSION_API = 'easydsh/api/sessions/delete'
    // plugins.bundle.config is keyed by the npm package name of the bundle
    // itself (no "#<row id>" suffix); DSH renders it on the EasyDSH bundle
    // detail page's Settings tab, which is the plugin's only settings entry.
    const BUNDLE_KEY = 'easydsh'
    const PREP_URL = 'https://github.com/chenpey/easysuite/blob/main/easydsh/README.md'
    const PROTOCOL_ERROR = Symbol('protocol-error')
    const LOAD_TIMEOUT = Symbol('load-timeout')
    const GET_TIMEOUT_CONFIG_MS = 30000
    const WRITE_TIMEOUT_CONFIG_MS = 30000
    const WRITE_TIMEOUT_PROVISION_MS = 310000
    const WRITE_TIMEOUT_CLEANUP_MS = 190000
    const WRITE_TIMEOUT_DELETE_SESSION_MS = 15000
    const UPDATE_SUBMIT_TIMEOUT_MS = 180000
    const UPDATE_RELOAD_POLL_INTERVAL_MS = 1000
    const UPDATE_RELOAD_POLL_TIMEOUT_MS = 5000
    const UPDATE_RELOAD_TIMEOUT_MS = 30000
    // Consecutive 401/403 answers tolerated while polling the reload state.
    const UPDATE_RELOAD_AUTH_RETRY_LIMIT = 3

    const zh = {
      summary: 'EasyDSH：从手机、平板或另一台电脑远程连接并访问你的 DSH。',
      loading: '正在读取配置…',
      loadFailed: '读取配置失败',
      retry: '重试',
      clockSkewInvalid: '时钟偏差必须是 0–120 之间的数字。',
      saveFailed: '保存失败',
      sectionGuide: '快速开始',
      guideIntro: '要让手机、平板或另一台电脑连上本机 DSH，先在 Cloudflare 准备域名和 API Token，然后：',
      guideStep1: '「公网主机名」推荐使用 dsh.你的域名，例如 dsh.example.com。留空也可以：Token 只能访问一个 Zone 时，自动配置会使用 dsh.<该 Zone>。',
      guideStep2: '在「一键配置」粘贴 Cloudflare API Token，点「自动配置并启用」。插件会创建或复用 Access 应用与 Allow 策略、Tunnel、路由和 DNS 记录，然后保存并启用。',
      guideStep3: '在手机、平板或另一台电脑打开公网主机名，用 Cloudflare Access 登录后即可进入 DSH。',
      guideLink: '打开使用说明',
      sectionAuto: '一键配置',
      autoIntro: '只需公网主机名和 Cloudflare API Token。点一下，插件会在 Cloudflare 创建或复用 Access 应用、Tunnel 与 DNS 记录，并自动保存、启用。',
      apiToken: 'Cloudflare API Token',
      apiTokenHint: '在 Cloudflare 控制台创建。自动配置时存入 DSH Credentials。轮换或更换 Token 时直接填写新的 Token，再点击「自动配置并启用」。',
      apiTokenPlaceholderEmpty: '粘贴 Cloudflare API Token',
      apiTokenPlaceholderKeep: '已保存；留空则继续使用',
      provision: '自动配置并启用',
      provisioning: '正在配置 Cloudflare…',
      provisioned: '已自动配置 Cloudflare，并保存、启用了远程访问。',
      provisionedReused: '已自动配置 Cloudflare，并保存、启用了远程访问。已有的 Access 应用保留其现有策略；如果登录被拒绝，请在 Cloudflare 确认该应用的 Access policy。',
      provisionedReusedUpdated: '已自动配置 Cloudflare，并保存、启用了远程访问。已复用已有的 Access 应用，并按当前允许身份更新了 Allow 策略。',
      provisionedReusedUnknown: '已自动配置 Cloudflare，并保存、启用了远程访问。已复用已有的 Access 应用；如需确认其 Access 策略，请在 Cloudflare 控制台查看。',
      provisionedOwnerEmail: 'Allow 策略已放行 Cloudflare 账号邮箱：',
      provisionTokenFailed: 'Cloudflare 已配置并启用，但 API Token 未能保存到 DSH Credentials。输入框已保留 Token，请再次点「自动配置并启用」重试。',
      provisionFailed: '自动配置失败',
      publicHostname: '公网主机名（Public hostname）',
      publicHostnameHint: '推荐使用 dsh.你的域名，例如 dsh.example.com。留空时，如果 Token 只可访问一个 Zone，自动配置会使用 dsh.<该 Zone>。与 Access 的 Public hostname 相同；也可以粘贴 https://dsh.example.com。',
      hostTrusted: 'DSH 已信任这个主机名。',
      hostAutoTrust: '配置并启用时会自动把该主机名加入 DSH 的 connection.trustedHosts。',
      readOnlyRemote: '当前页面经 Cloudflare 公网域名访问，配置为只读。请在本机 DSH 页面修改并启用：',
      apiTokenNeeded: '请先粘贴 Cloudflare API Token，才能自动配置并启用。',
      sectionCleanup: '停用与清理',
      disable: '停用',
      disabling: '正在停用…',
      disabledDone: '已停用远程访问；已保存的凭据与 Cloudflare 云端资源保持不变。',
      cleanupNeedsHostname: '当前没有有效的已保存公网主机名，无法删除 Cloudflare 资源；可使用「停用」。',
      cleanupHint: '「停用」只暂停远程访问，保留已保存的凭据（Tunnel Token 与 API Token）与 Cloudflare 云端资源；「停用并清理」会清除本地保存的凭据，并始终删除已保存主机名对应的 Access 应用、DNS CNAME 与 ingress 规则（共享 Tunnel 保留），此操作不可恢复。',
      cleanup: '停用并清理',
      cleaning: '正在清理…',
      cleanupDeleteConfirm: '停用远程访问、清除本地保存的凭据，并删除 {hostname} 对应的 Cloudflare Access 应用、DNS CNAME 与 ingress 规则？此操作不可恢复（共享 Tunnel 保留）。',
      cleanupDeleted: '已停用远程访问、清理本地凭据，并删除云端资源。',
      cleanupPartialDelete: '已停用远程访问并清除 Tunnel Token，但部分云端资源未能删除。已保存的 Cloudflare API Token 由服务端保留以便重试；本次粘贴但尚未保存的 Token 仍保留在输入框中，可直接重试：',
      cleanupAccessSkipped: '已停用远程访问并清除本地保存的凭据（Tunnel Token 与已保存的 Cloudflare API Token），但 Access 应用未自动删除（原因：{reason}）。请到 Cloudflare 控制台人工核对并删除该 Access 应用；云端资源尚未全部删除。',
      cleanupFailed: '清理失败',
      requestTimeout: '请求超时：服务器可能已完成更改，请刷新或重新加载页面确认当前状态。',
      invalidResponse: '服务端响应异常（缺少有效配置），请重新加载确认当前状态。',
      trustedHostsExpressionPreserved: 'trustedHosts 使用表达式配置，插件无法自动移除旧的公网主机名；请在 DSH 配置中手动核对 Host 信任项。',
      updateAvailable: 'EasyDSH 有新版本 {latest}（当前 {current}），在终端运行下面命令获取更新：\ndsh plugin --profile desktop exec easydsh-update',
      updateAndReload: '更新并重启插件',
      updatingPlugin: '正在更新插件…',
      reloadingPlugin: '正在重载插件…',
      pluginUpToDate: '插件已是最新版本，无需重启。',
      pluginReloaded: '插件已更新并重载，正在刷新页面…',
      pluginUpdateFailed: '更新插件失败',
      pluginUpdateInProgress: '插件更新或配置写入正在进行，请稍候再试。',
      pluginUpdateHmrUnavailable: '当前 DSH 宿主版本不支持插件热重载，请升级到最新版 DSH 或在终端运行 easydsh-update 后手动重启。',
      pluginUpdateUnavailable: '当前环境无法自动更新插件，请在终端运行 easydsh-update。',
      pluginUpdateTimeout: '更新插件超时，请检查网络后重试，或在终端运行 easydsh-update。',
      pluginRestartRequired: '插件已更新，但需要手动重启 DSH 才能生效。',
      pluginRestartReasonPackageMoved: '插件已更新，但新版本被安装到了不同目录；重启 DSH 后才会加载新版本。',
      pluginRestartReasonModuleComparison: '插件已更新，但无法确认文件变化；重启 DSH 后新版本才会生效。',
      pluginRestartReasonNoHmr: '插件已更新，但本机 DSH 未启用热重载；重启 DSH 后新版本才会生效。',
      pluginRestartReasonUnmanagedPlugin: '插件已更新，但该插件由 DSH 组合之外加载；重启 DSH 后新版本才会生效。',
      pluginRestartReasonHostModule: '插件已更新，但新版本改动了 DSH 宿主模块；重启 DSH 后新版本才会生效。',
      pluginReloadFailed: '插件已更新，但热重载失败，请手动重启 DSH。',
      pluginReloadTimeout: '插件已更新，但等待重载超时；请手动刷新页面确认。',
      pluginUpdateAuthRequired: '登录状态已失效，请重新登录后再试。',
      sectionOwnedPlugins: '自写插件',
      ownedPluginsIntro: '列出当前 profile 中的自写插件（github:chenpey/...），支持逐个更新并在进程内热重载。',
      ownedPluginInstalled: '已安装',
      ownedPluginLatest: '最新',
      ownedPluginVersionUnknown: '未知',
      ownedPluginUpdateAction: '更新并热重载',
      ownedPluginReloaded: '插件已更新并热重载；该插件可能仍需按其说明执行同步或手动重启 DSH。',
      pluginUpdateDshBusy: 'DSH 当前有正在运行或排队中的任务，请等待任务完成后再更新插件。',
      pluginUpdateBusyUnknown: '无法确认 DSH 当前是否空闲，为避免中断任务，暂不允许更新插件。',
      pluginUpdateNotAllowed: '该插件不在允许更新的自写插件白名单中。',
      pluginUpdateInvalidName: '无效的插件包名。',
      deleteSession: '删除会话',
      deleteSessionConfirm: '永久删除会话「{title}」？该会话及其子代理/侧边对话的历史记录将被彻底移除，此操作不可恢复。',
      deleteSessionSuccess: '已永久删除会话。',
      deleteSessionRefreshFailed: '会话已永久删除，但刷新列表失败，请手动刷新页面。',
      deleteSessionFailed: '删除会话失败',
      deleteSessionInUse: '删除失败：该会话当前正被 DSH 占用（正在运行或本次启动曾打开），请重启 DSH 后再试。',
      deleteSessionNotFound: '找不到该会话，可能已被删除；已刷新列表。',
      deleteSessionSubagent: '删除失败：子代理会话不能单独删除，请删除创建它的父会话。',
      deleteSessionUnsupported: '删除失败：当前 DSH 宿主版本或会话存储后端不支持删除会话。',
      deleteSessionTimeout: '删除失败：等待释放会话占用超时，请稍后重试。',
      deleteSessionPartialFailed: '删除未能完全完成，部分历史或记录可能仍存在；已刷新列表，请核对。',
      deleteSessionOwnerOnly: '删除失败：只有 DSH owner 可以删除会话。',
      deleteSessionUnavailable: '删除失败：工作区服务当前不可用。',
      deleteSessionRequestTimeout: '删除会话请求超时，请刷新页面确认会话是否已删除。',
    }

    const en = {
      summary: 'EasyDSH: connect to and use your DSH remotely from your phone, tablet or another computer.',
      loading: 'Loading configuration…',
      loadFailed: 'Could not load the configuration',
      retry: 'Retry',
      clockSkewInvalid: 'Clock skew must be a number between 0 and 120.',
      saveFailed: 'Save failed',
      sectionGuide: 'Quick start',
      guideIntro: 'To reach this DSH from your phone, tablet or another computer, prepare a Cloudflare-hosted domain and an API Token, then:',
      guideStep1: 'Use dsh.your-domain as the Public hostname, for example dsh.example.com. Or leave it empty: when the token can access one zone, setup uses dsh.<that zone>.',
      guideStep2: 'Paste your Cloudflare API Token under One-click setup and press “Configure and enable”. The plugin creates or reuses the Access application and Allow policy, Tunnel, its route and the DNS record, then saves and enables remote access.',
      guideStep3: 'Open the public hostname on your phone, tablet or another computer, sign in through Cloudflare Access, and you are in DSH.',
      guideLink: 'Open the usage guide',
      sectionAuto: 'One-click setup',
      autoIntro: 'Only a public hostname and a Cloudflare API Token are needed. One click finds or creates the Access application, Tunnel and DNS record in Cloudflare, then saves and enables the plugin.',
      apiToken: 'Cloudflare API Token',
      apiTokenHint: 'Create it in the Cloudflare dashboard. It is stored in DSH Credentials when you configure and enable remote access. To rotate or replace the token, enter the new token here and press “Configure and enable”.',
      apiTokenPlaceholderEmpty: 'Paste your Cloudflare API Token',
      apiTokenPlaceholderKeep: 'Saved; leave blank to keep using it',
      provision: 'Configure and enable',
      provisioning: 'Configuring Cloudflare…',
      provisioned: 'Cloudflare is configured; remote access is saved and enabled.',
      provisionedReused: 'Cloudflare is configured and remote access is saved and enabled. An existing Access application keeps its current policies; if sign-in is refused, check its Access policy in Cloudflare.',
      provisionedReusedUpdated: 'Cloudflare is configured and remote access is saved and enabled. An existing Access application was reused and its Allow policy was updated to match the current allowed identities.',
      provisionedReusedUnknown: 'Cloudflare is configured and remote access is saved and enabled. An existing Access application was reused; check its Access policy in Cloudflare if you need to confirm it.',
      provisionedOwnerEmail: 'The Allow policy grants the Cloudflare account email:',
      provisionTokenFailed: 'Cloudflare is configured and enabled, but the API Token could not be saved to DSH Credentials. The token is still in the input; press “Configure and enable” to retry.',
      provisionFailed: 'Automatic setup failed',
      publicHostname: 'Public hostname',
      publicHostnameHint: 'We recommend dsh.your-domain, for example dsh.example.com. Leave it empty and, when the token can access exactly one zone, setup uses dsh.<that zone>. It matches the Access Public hostname; a full URL also works.',
      hostTrusted: 'DSH already trusts this hostname.',
      hostAutoTrust: 'Configuring and enabling remote access adds this hostname to DSH connection.trustedHosts.',
      readOnlyRemote: 'This page is read-only because it is served through the public Cloudflare hostname. Configure and enable from a local DSH page:',
      apiTokenNeeded: 'Paste a Cloudflare API Token first to configure and enable remote access.',
      sectionCleanup: 'Disable & cleanup',
      disable: 'Disable',
      disabling: 'Disabling…',
      disabledDone: 'Remote access is disabled; saved credentials and Cloudflare resources are unchanged.',
      cleanupNeedsHostname: 'No valid saved public hostname is available to delete Cloudflare resources for; use “Disable”.',
      cleanupHint: '“Disable” only pauses remote access and keeps the saved credentials (Tunnel Token and API Token) and Cloudflare resources. “Disable & cleanup” clears locally stored credentials and always deletes the Access application, DNS CNAME and ingress rule for the saved hostname (the shared Tunnel is kept); it cannot be undone.',
      cleanup: 'Disable & cleanup',
      cleaning: 'Cleaning up…',
      cleanupDeleteConfirm: 'Disable remote access, clear locally stored credentials and delete the Cloudflare Access application, DNS CNAME and ingress rule for {hostname}? This cannot be undone (the shared Tunnel is kept).',
      cleanupDeleted: 'Remote access is disabled, local credentials are cleared, and cloud resources were deleted.',
      cleanupPartialDelete: 'Remote access is disabled and the Tunnel Token is cleared, but some cloud resources could not be deleted. The stored Cloudflare API Token is kept by the server for retry; the token you pasted but did not save stays in the input so you can retry directly:',
      cleanupAccessSkipped: 'Remote access is disabled and the locally stored credentials (Tunnel Token and saved Cloudflare API Token) are cleared, but the Access application was not deleted automatically (reason: {reason}). Check and delete the Access application manually in the Cloudflare dashboard; not all cloud resources have been deleted.',
      cleanupFailed: 'Cleanup failed',
      requestTimeout: 'The request timed out. The server may have completed the change; refresh or reload the page to confirm the current state.',
      invalidResponse: 'The server response is invalid (missing configuration). Reload to confirm the current state.',
      trustedHostsExpressionPreserved: 'trustedHosts is configured as an expression, so the plugin cannot remove the old public hostname automatically; review the trusted hosts in your DSH configuration manually.',
      updateAvailable: 'EasyDSH {latest} is available (you have {current}). Run the command below in a terminal to get the update:\ndsh plugin --profile desktop exec easydsh-update',
      updateAndReload: 'Update and reload plugin',
      updatingPlugin: 'Updating plugin…',
      reloadingPlugin: 'Reloading plugin…',
      pluginUpToDate: 'Plugin is already up to date.',
      pluginReloaded: 'Plugin updated and reloaded; refreshing page…',
      pluginUpdateFailed: 'Plugin update failed',
      pluginUpdateInProgress: 'A plugin update or configuration write is already in progress. Try again shortly.',
      pluginUpdateHmrUnavailable: 'This DSH host version does not support plugin hot-reload. Upgrade DSH or run easydsh-update in a terminal and restart manually.',
      pluginUpdateUnavailable: 'Automatic plugin update is unavailable in this environment. Run easydsh-update in a terminal.',
      pluginUpdateTimeout: 'Plugin update timed out. Check your network and retry, or run easydsh-update in a terminal.',
      pluginRestartRequired: 'Plugin updated, but DSH needs a manual restart to apply it.',
      pluginRestartReasonPackageMoved: 'Plugin updated, but the new version was installed into a different directory. Restart DSH so it loads the new version.',
      pluginRestartReasonModuleComparison: 'Plugin updated, but the changed files could not be confirmed. Restart DSH to apply the new version.',
      pluginRestartReasonNoHmr: 'Plugin updated, but hot-reload is not enabled on this DSH host. Restart DSH to apply the new version.',
      pluginRestartReasonUnmanagedPlugin: 'Plugin updated, but the host loads this plugin outside the DSH composition. Restart DSH to apply the new version.',
      pluginRestartReasonHostModule: 'Plugin updated, but the new version changes a DSH host module. Restart DSH to apply the new version.',
      pluginReloadFailed: 'Plugin updated, but hot-reload failed. Restart DSH manually.',
      pluginReloadTimeout: 'Plugin updated, but waiting for reload timed out; refresh the page to confirm.',
      pluginUpdateAuthRequired: 'Your sign-in has expired; sign in again and retry.',
      sectionOwnedPlugins: 'Self-authored plugins',
      ownedPluginsIntro: 'Self-authored plugins installed in this profile (github:chenpey/...); update and hot-reload one plugin at a time.',
      ownedPluginInstalled: 'Installed',
      ownedPluginLatest: 'Latest',
      ownedPluginVersionUnknown: 'Unknown',
      ownedPluginUpdateAction: 'Update and reload',
      ownedPluginReloaded: 'Plugin updated and reloaded; it may still require running its own sync step or restarting DSH.',
      pluginUpdateDshBusy: 'DSH has running or queued tasks; wait until they finish before updating plugins.',
      pluginUpdateBusyUnknown: 'Could not confirm whether DSH is idle; plugin updates are paused to avoid interrupting active work.',
      pluginUpdateNotAllowed: 'This plugin is not in the self-authored plugin allowlist.',
      pluginUpdateInvalidName: 'Invalid plugin package name.',
      deleteSession: 'Delete session',
      deleteSessionConfirm: 'Permanently delete session “{title}”? Its history and any subagent or side conversations will be removed and cannot be undone.',
      deleteSessionSuccess: 'Session permanently deleted.',
      deleteSessionRefreshFailed: 'Session permanently deleted, but refreshing the list failed. Reload the page to update it.',
      deleteSessionFailed: 'Failed to delete session',
      deleteSessionInUse: 'Delete failed: this session is currently held by DSH (running or opened during this run). Restart DSH and try again.',
      deleteSessionNotFound: 'Session not found; it may already have been deleted. The list has been refreshed.',
      deleteSessionSubagent: 'Delete failed: a subagent session cannot be deleted on its own; delete its parent session instead.',
      deleteSessionUnsupported: 'Delete failed: this DSH host version or session storage backend does not support deleting sessions.',
      deleteSessionTimeout: 'Delete failed: timed out waiting to release the session. Please try again.',
      deleteSessionPartialFailed: 'Deletion did not fully complete; some history or records may remain. The list has been refreshed.',
      deleteSessionOwnerOnly: 'Delete failed: only the DSH owner can delete sessions.',
      deleteSessionUnavailable: 'Delete failed: the workspace service is currently unavailable.',
      deleteSessionRequestTimeout: 'Delete session request timed out. Refresh the page to confirm whether the session was deleted.',
    }

    // Update reminder banner rule, injected through STYLE below. Inside the
    // plugin detail page the banner sticks under DSH's own sticky page bar
    // (--plugin-header-compact-height is that bar's height in the workspace
    // layout, and z-index 4 keeps the banner below the bar's z-index 5) so it
    // stays readable while the Settings tab scrolls. The <=767px compact layout
    // keeps it in flow: there DSH paints a sticky "back to list" bar in the
    // same top slot, and the banner must not cover its back button.
    const UPDATE_CSS = '.cfr-update { position: sticky; top: var(--plugin-header-compact-height, 52px); z-index: 4; display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0; padding: 10px 12px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-warn-primary); font-size: 12px; line-height: 1.5; } .cfr-update-text { margin: 0; min-width: 0; flex: 1; overflow-wrap: anywhere; white-space: pre-line; } .cfr-update-button { flex: none; white-space: nowrap; } @media (max-width: 767px) { .cfr-update { position: static; } } @media (max-width: 520px) { .cfr-update { flex-direction: column; align-items: stretch; } .cfr-update-button { width: 100%; } }'

    const STYLE = String.raw`
.cfr-root { display: flex; flex-direction: column; gap: 24px; max-width: 720px; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.cfr-section { display: flex; flex-direction: column; }
.cfr-section-title { margin: 0 0 8px; font-size: 14px; font-weight: 500; line-height: 20px; color: var(--dsw-alias-label-primary); }
.cfr-panel { display: flex; flex-direction: column; padding: 0 16px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); }
.cfr-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; }
.cfr-panel > .cfr-field + .cfr-field { border-top: 0.5px solid var(--dsw-alias-border-l1); }
.cfr-section > .cfr-field + .cfr-field { border-top: 0.5px solid var(--dsw-alias-border-l1); }
.cfr-label { font-size: 13px; font-weight: 500; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.cfr-input { box-sizing: border-box; width: 100%; height: 34px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1, transparent); font: inherit; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.cfr-input:focus-visible { outline: none; border-color: var(--dsw-alias-brand-primary); }
.cfr-input:disabled { color: var(--dsw-alias-label-secondary); cursor: default; opacity: 0.8; }
.cfr-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.cfr-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding-top: 4px; }
.cfr-button { appearance: none; border: 1px solid transparent; border-radius: var(--dsw-radius-md, 8px); padding: 5px 14px; font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-1); }
.cfr-button:disabled { opacity: 0.4; cursor: default; }
.cfr-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.cfr-button-secondary { background: transparent; border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); }
.cfr-notice { margin: 0; font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.cfr-notice-error { color: var(--dsw-alias-state-error-primary); }
.cfr-notice-ok { color: var(--dsw-alias-state-success-primary); }
.cfr-readonly { margin: 0; padding: 10px 12px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-warn-primary); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
${UPDATE_CSS}
.cfr-loading { margin: 0; color: var(--dsw-alias-label-secondary); }
.cfr-guide { padding: 12px 16px; gap: 8px; }
.cfr-guide-intro { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.cfr-steps { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; font-size: 12px; line-height: 1.5; }
.cfr-steps li { margin: 0; }
.cfr-links { display: flex; flex-wrap: wrap; gap: 12px; }
.cfr-link { align-self: flex-start; font-size: 12px; line-height: 1.5; font-weight: 500; color: var(--dsw-alias-link); text-decoration: none; }
.cfr-link:hover, .cfr-link:focus-visible { text-decoration: underline dotted; text-underline-offset: 3px; }
.cfr-plugin-row { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; }
.cfr-plugin-row + .cfr-plugin-row { border-top: 0.5px solid var(--dsw-alias-border-l1); }
.cfr-plugin-row-head { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 8px; min-width: 0; }
.cfr-plugin-name { font-size: 13px; font-weight: 500; line-height: 1.5; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.cfr-plugin-versions { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.cfr-plugin-row > .cfr-actions { padding-top: 0; }
@media (max-width: 520px) { .cfr-panel { padding: 0 12px; } .cfr-actions { flex-direction: column; align-items: stretch; } .cfr-button { width: 100%; } .cfr-plugin-row-head { flex-direction: column; align-items: flex-start; } }
`

    function splitIdentities(text) {
      return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    }

    function trimOrEmpty(value) {
      return typeof value === 'string' ? value.trim() : ''
    }

    function stringList(value) {
      return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item !== '') : []
    }

    function comparableHostname(value) {
      const raw = trimOrEmpty(value).toLowerCase()
      if (raw === '' || !raw.includes('://')) return raw
      let url
      try {
        url = new URL(raw)
      } catch {
        return raw
      }
      if ((url.protocol !== 'http:' && url.protocol !== 'https:')
        || url.username !== '' || url.password !== '' || url.port !== ''
        || url.search !== '' || url.hash !== ''
        || (url.pathname !== '/' && url.pathname !== '')) {
        return raw
      }
      // The server also rejects an explicit default port by checking the
      // alternate scheme, where that port is no longer the default.
      let alternate
      try {
        alternate = new URL(raw.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === 'https:' ? 'http:' : 'https:'))
      } catch {
        return raw
      }
      if (alternate.port !== '') return raw
      return url.hostname
    }

    function isRecord(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function validServerData(data) {
      return isRecord(data) && data.ok === true && isRecord(data.config) && Array.isArray(data.config.allowedIdentities)
    }

    function isUsableSavedHostname(host) {
      if (typeof host !== 'string' || host === '' || host.length > 253) return false
      if (host.includes('://') || /[\s/?#@*:\\]/.test(host)) return false
      if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false
      if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '::1'
        || /^127(?:\.\d{1,3}){3}$/.test(host) || /^\d+(?:\.\d+){3}$/.test(host)) return false
      const labels = host.split('.')
      if (labels.length < 2) return false
      return labels.every((label) => label.length > 0 && label.length <= 63
        && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
    }

    function configFromForm(form, identitiesText, clockSkewText) {
      const skewText = trimOrEmpty(clockSkewText)
      return {
        enabled: form.enabled === true,
        publicHostname: trimOrEmpty(form.publicHostname),
        teamDomain: trimOrEmpty(form.teamDomain),
        audience: trimOrEmpty(form.audience),
        allowedIdentities: [...new Set(splitIdentities(identitiesText))],
        clockSkewSeconds: skewText === '' ? 30 : Number(skewText),
      }
    }

    function snapshotFromServer(config) {
      return configFromForm(
        { ...config, enabled: config.enabled === true },
        (Array.isArray(config.allowedIdentities) ? config.allowedIdentities : []).join('\n'),
        String(config.clockSkewSeconds ?? 30),
      )
    }

    function errorText(error) {
      if (error instanceof Error && error.message) return error.message
      return String(error)
    }

    function confirmDestructive(message) {
      return typeof window.confirm === 'function' && window.confirm(message) === true
    }

    function clockSkewValid(text) {
      const trimmed = trimOrEmpty(text)
      if (trimmed === '') return true
      const value = Number(trimmed)
      return Number.isFinite(value) && value >= 0 && value <= 120
    }

    async function fetchConfig(signal) {
      const res = await fetch(API, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
        signal,
      })
      let data = null
      try {
        data = await res.json()
      } catch {
        data = null
      }
      return { data, status: res.status }
    }

    function Field(props) {
      return h('div', { className: 'cfr-field' },
        props.label === undefined
          ? null
          : props.htmlFor !== undefined
            ? h('label', { className: 'cfr-label', htmlFor: props.htmlFor }, props.label)
            : h('span', { className: 'cfr-label' }, props.label),
        props.children,
        props.hint === undefined ? null : h('p', { className: 'cfr-hint', id: props.hintId }, props.hint),
      )
    }

    function TextField({ label, id, hint, hintId, value, disabled, type = 'text', onChange, ...inputProps }) {
      return h(Field, { label, htmlFor: id, hint, hintId },
        h('input', {
          className: 'cfr-input',
          id,
          type,
          value,
          disabled,
          autoComplete: 'off',
          spellCheck: false,
          'aria-describedby': hintId,
          onChange: (event) => { onChange(event.target.value) },
          ...inputProps,
        }),
      )
    }

    // Background update reminder for the EasyDSH bundle Settings tab: strictly
    // once per mount, only on a full page view, and silent on every failure.
    function useUpdateReminder(view) {
      const [update, setUpdate] = useState(null)
      const updateChecked = useRef(false)
      useEffect(() => {
        if (view !== 'page' || updateChecked.current) return
        updateChecked.current = true
        const controller = new AbortController()
        let active = true
        const run = async () => {
          try {
            const res = await fetch(UPDATE_API, {
              method: 'GET',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { accept: 'application/json' },
              signal: controller.signal,
            })
            if (!res?.ok) return
            let data = null
            try {
              data = await res.json()
            } catch {
              data = null
            }
            if (!active || data === null || typeof data !== 'object') return
            if (data.ok === true && data.hasUpdate === true && typeof data.latest === 'string' && data.latest !== '') {
              setUpdate({ latest: data.latest, current: typeof data.current === 'string' ? data.current : '' })
            }
          } catch {
            // Offline host, abort, network failure: a reminder must never surface as an error.
          }
        }
        void run()
        return () => {
          active = false
          if (typeof controller.abort === 'function') controller.abort()
        }
      }, [view])
      const clearUpdate = useCallback(() => { setUpdate(null) }, [])
      return { update, clearUpdate }
    }

    function updateBanner(t, update, { updatePhase, busy, onUpdate }) {
      if (update === null) return null
      const label = updatePhase === 'reloading'
        ? t('reloadingPlugin')
        : updatePhase === 'updating'
          ? t('updatingPlugin')
          : t('updateAndReload')
      return h('div', { className: 'cfr-update', role: 'status' },
        h('p', { className: 'cfr-update-text' },
          t('updateAvailable').replace('{latest}', update.latest).replace('{current}', update.current),
        ),
        h('button', {
          type: 'button',
          className: 'cfr-button cfr-update-button',
          disabled: busy,
          onClick: onUpdate,
        }, label),
      )
    }

    // Map the host's reconcileProfile() restartReason to the most specific notice;
    // unknown reasons and pending modules fall back to the generic restart notice.
    function restartReasonNoticeKey(reason) {
      switch (reason) {
        case 'package-moved': return 'pluginRestartReasonPackageMoved'
        case 'module-comparison': return 'pluginRestartReasonModuleComparison'
        case 'no-hmr': return 'pluginRestartReasonNoHmr'
        case 'unmanaged-plugin': return 'pluginRestartReasonUnmanagedPlugin'
        case 'host-module': return 'pluginRestartReasonHostModule'
        default: return 'pluginRestartRequired'
      }
    }

    // Localized text for a rejected `POST easydsh/api/update`, shared by the
    // EasyDSH update banner and the self-authored plugin rows. The allowlist
    // rejection is checked before the 401/403 sign-in mapping so a missing
    // allowlist entry never reads as an expired sign-in.
    const PLUGIN_UPDATE_ERROR_KEYS = {
      'update-in-progress': 'pluginUpdateInProgress',
      'hmr-unavailable': 'pluginUpdateHmrUnavailable',
      'update-unavailable': 'pluginUpdateUnavailable',
      'update-timeout': 'pluginUpdateTimeout',
      'dsh-busy': 'pluginUpdateDshBusy',
      'busy-unknown': 'pluginUpdateBusyUnknown',
      'invalid-package-name': 'pluginUpdateInvalidName',
    }

    function pluginUpdateErrorText(t, status, data) {
      const code = isRecord(data) && typeof data.code === 'string' ? data.code : ''
      if (code === 'package-not-allowed') return t('pluginUpdateNotAllowed')
      if (Object.hasOwn(PLUGIN_UPDATE_ERROR_KEYS, code)) return t(PLUGIN_UPDATE_ERROR_KEYS[code])
      if (status === 401 || status === 403) return t('pluginUpdateAuthRequired')
      return `${t('pluginUpdateFailed')} (HTTP ${status})`
    }

    // Shape gate for `GET easydsh/api/plugins`: every row must carry string
    // name/version/spec, anything else keeps the previous list. EasyDSH itself
    // is filtered out because the top update banner owns it.
    function ownedPluginsFrom(data) {
      if (!isRecord(data) || data.ok !== true || !Array.isArray(data.plugins)) return null
      const plugins = []
      for (const item of data.plugins) {
        if (!isRecord(item)) return null
        if (typeof item.name !== 'string' || typeof item.version !== 'string' || typeof item.spec !== 'string') return null
        if (item.name === 'easydsh') continue
        plugins.push({
          name: item.name,
          version: item.version,
          latest: typeof item.latest === 'string' && item.latest !== '' ? item.latest : null,
        })
      }
      return plugins
    }

    // Background list of the profile's self-authored plugins: one silent GET on
    // a full page view, silent on every failure, plus a silent refetch that
    // keeps the locally known versions when it cannot adopt a response.
    function useOwnedPlugins(view) {
      const [plugins, setPlugins] = useState([])
      const listLoaded = useRef(false)
      const listSeq = useRef(0)
      const listController = useRef(null)
      const fetchPlugins = useCallback(async () => {
        listSeq.current += 1
        const seq = listSeq.current
        const previous = listController.current
        if (previous !== null && typeof previous.abort === 'function') previous.abort()
        const controller = new AbortController()
        listController.current = controller
        try {
          const res = await fetch(PLUGINS_API, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json' },
            signal: controller.signal,
          })
          if (listSeq.current !== seq || res?.ok !== true) return
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (listSeq.current !== seq) return
          const next = ownedPluginsFrom(data)
          if (next === null) return
          setPlugins(next)
        } catch {
          // Offline host, abort, network failure: the list check stays silent.
        } finally {
          if (listController.current === controller) listController.current = null
        }
      }, [])
      const cancelFetch = useCallback(() => {
        listSeq.current += 1
        const controller = listController.current
        listController.current = null
        if (controller !== null && typeof controller.abort === 'function') controller.abort()
      }, [])
      const setPluginVersion = useCallback((name, version) => {
        setPlugins((prev) => prev.map((pkg) => (pkg.name === name ? { ...pkg, version } : pkg)))
      }, [])
      useEffect(() => {
        if (view === 'page' && !listLoaded.current) {
          listLoaded.current = true
          void fetchPlugins()
        }
        return cancelFetch
      }, [view, fetchPlugins, cancelFetch])
      return { plugins, fetchPlugins, setPluginVersion }
    }

    // Rendered in the EasyDSH bundle detail page's "Settings" tab by DSH's
    // plugins.bundle.config slot, which is the plugin's only settings entry.
    function CloudflareRemoteSettings(props) {
      const t = props.t
      const view = props.view
      const [phase, setPhase] = useState('loading')
      const [server, setServer] = useState(null)
      const [form, setForm] = useState(null)
      const [identitiesText, setIdentitiesText] = useState('')
      const [clockSkewText, setClockSkewText] = useState('30')
      const [apiTokenInput, setApiTokenInput] = useState('')
      const [loadError, setLoadError] = useState('')
      const [disabling, setDisabling] = useState(false)
      const [provisioning, setProvisioning] = useState(false)
      const [cleaningUp, setCleaningUp] = useState(false)
      const [updatePhase, setUpdatePhase] = useState('')
      const [notice, setNotice] = useState(null)
      const [rowUpdate, setRowUpdate] = useState(null)
      const [rowNotices, setRowNotices] = useState({})
      const actionLock = useRef(false)
      const ticketSeq = useRef(0)
      const activeTicket = useRef(0)
      const getController = useRef(null)
      const getTimer = useRef(null)
      const writeSeq = useRef(0)
      const activeWrite = useRef(0)
      const writeController = useRef(null)
      const writeTimer = useRef(null)
      const updateSeq = useRef(0)
      const activeUpdate = useRef(0)
      const updateController = useRef(null)
      const updateTimer = useRef(null)
      const reloadRequested = useRef(false)
      const onPage = useRef(view === 'page')
      onPage.current = view === 'page'

      const invalidateGet = useCallback(() => {
        activeTicket.current = 0
        const controller = getController.current
        getController.current = null
        if (controller !== null && typeof controller.abort === 'function') controller.abort()
        const timer = getTimer.current
        getTimer.current = null
        if (timer !== null) window.clearTimeout(timer)
      }, [])

      const cancelUpdate = useCallback(() => {
        activeUpdate.current = 0
        const controller = updateController.current
        updateController.current = null
        if (controller !== null && typeof controller.abort === 'function') controller.abort()
        const timer = updateTimer.current
        updateTimer.current = null
        if (timer !== null) window.clearTimeout(timer)
        setUpdatePhase('')
        setRowUpdate(null)
      }, [])

      const cancelWrites = useCallback(() => {
        activeWrite.current = 0
        const controller = writeController.current
        writeController.current = null
        if (controller !== null && typeof controller.abort === 'function') controller.abort()
        const timer = writeTimer.current
        writeTimer.current = null
        if (timer !== null) window.clearTimeout(timer)
        cancelUpdate()
        actionLock.current = false
        setDisabling(false)
        setProvisioning(false)
        setCleaningUp(false)
      }, [cancelUpdate])

      const beginGet = useCallback(() => {
        invalidateGet()
        ticketSeq.current += 1
        const ticket = ticketSeq.current
        activeTicket.current = ticket
        const controller = new AbortController()
        getController.current = controller
        return { ticket, signal: controller.signal, controller }
      }, [invalidateGet])

      const isCurrentGet = useCallback((ticket) => (
        activeTicket.current === ticket && onPage.current === true
      ), [])

      const beginGetTimeout = useCallback(({ ticket, controller, onTimeout }) => {
        const timer = window.setTimeout(() => {
          if (!isCurrentGet(ticket)) return
          activeTicket.current = 0
          if (getController.current === controller) getController.current = null
          if (getTimer.current === timer) getTimer.current = null
          if (typeof controller.abort === 'function') controller.abort()
          onTimeout()
        }, GET_TIMEOUT_CONFIG_MS)
        getTimer.current = timer
        return () => {
          window.clearTimeout(timer)
          if (getTimer.current === timer) getTimer.current = null
        }
      }, [isCurrentGet])

      const isCurrentWrite = useCallback((seq) => (
        activeWrite.current === seq && onPage.current === true
      ), [])

      const beginWrite = (kind, markBusy) => {
        const previousController = writeController.current
        activeWrite.current = 0
        if (previousController !== null && typeof previousController.abort === 'function') previousController.abort()
        writeSeq.current += 1
        const seq = writeSeq.current
        activeWrite.current = seq
        actionLock.current = true
        markBusy(true)
        const controller = new AbortController()
        writeController.current = controller
        const timeoutMs = kind === 'provision'
          ? WRITE_TIMEOUT_PROVISION_MS
          : kind === 'cleanup' ? WRITE_TIMEOUT_CLEANUP_MS : WRITE_TIMEOUT_CONFIG_MS
        const timer = window.setTimeout(() => {
          if (!isCurrentWrite(seq)) return
          activeWrite.current = 0
          if (writeController.current === controller) writeController.current = null
          if (writeTimer.current === timer) writeTimer.current = null
          if (typeof controller.abort === 'function') controller.abort()
          actionLock.current = false
          markBusy(false)
          setNotice({ kind: 'error', text: t('requestTimeout') })
        }, timeoutMs)
        writeTimer.current = timer
        const finish = () => {
          window.clearTimeout(timer)
          if (writeTimer.current === timer) writeTimer.current = null
          if (writeController.current === controller) writeController.current = null
          if (activeWrite.current !== seq) return
          activeWrite.current = 0
          actionLock.current = false
          markBusy(false)
        }
        return { seq, signal: controller.signal, finish }
      }

      const applyServer = useCallback((data) => {
        if (!validServerData(data)) return false
        setServer(data)
        const allowedIdentities = [...data.config.allowedIdentities]
        setForm({ ...data.config, allowedIdentities })
        setIdentitiesText(allowedIdentities.join('\n'))
        setClockSkewText(String(data.config.clockSkewSeconds ?? 30))
        setPhase('ready')
        return true
      }, [])

      const load = useCallback(async () => {
        const { ticket, signal, controller } = beginGet()
        setPhase('loading')
        setLoadError('')
        setNotice(null)
        const clearTimer = beginGetTimeout({
          ticket,
          controller,
          onTimeout: () => {
            setLoadError(LOAD_TIMEOUT)
            setPhase('error')
          },
        })
        try {
          const { data, status } = await fetchConfig(signal)
          if (!isCurrentGet(ticket)) return
          if (data === null || data === undefined || data.ok !== true) {
            const hasError = data !== null && data !== undefined && typeof data.error === 'string' && data.error.trim() !== ''
            const message = hasError ? data.error : `HTTP ${status}`
            throw new Error(message)
          }
          if (!validServerData(data)) {
            setLoadError(PROTOCOL_ERROR)
            setPhase('error')
            return
          }
          setApiTokenInput('')
          applyServer(data)
        } catch (error) {
          if (!isCurrentGet(ticket)) return
          setLoadError(errorText(error))
          setPhase('error')
        } finally {
          clearTimer()
        }
      }, [applyServer, beginGet, beginGetTimeout, isCurrentGet])

      useEffect(() => {
        if (view === 'page') void load()
        else {
          invalidateGet()
          cancelWrites()
        }
        return () => {
          invalidateGet()
          cancelWrites()
        }
      }, [view, load, invalidateGet, cancelWrites])

      const refreshAfterPartial = useCallback(async (writeSeqGuard) => {
        const { ticket, signal, controller } = beginGet()
        const clearTimer = beginGetTimeout({ ticket, controller, onTimeout: () => {} })
        try {
          const { data } = await fetchConfig(signal)
          if (!isCurrentGet(ticket)) return
          if (writeSeqGuard !== undefined && !isCurrentWrite(writeSeqGuard)) return
          if (!validServerData(data)) return
          // Keep typed token inputs: a partial write may have rolled them back.
          applyServer(data)
        } catch {
          // Keep showing the partial-save error with the previous view when the refresh fails.
        } finally {
          clearTimer()
        }
      }, [applyServer, beginGet, beginGetTimeout, isCurrentGet, isCurrentWrite])

      const { update, clearUpdate } = useUpdateReminder(view)
      const { plugins: ownedPlugins, fetchPlugins: refreshPlugins, setPluginVersion } = useOwnedPlugins(view)

      if (view === 'summary') return t('summary')

      if (phase === 'loading') {
        return h('p', { className: 'cfr-loading', role: 'status' }, t('loading'))
      }

      if (phase === 'error' || form === null || server === null) {
        return h('div', { className: 'cfr-root' },
          h('p', { className: 'cfr-notice cfr-notice-error', role: 'alert' }, `${t('loadFailed')}: ${loadError === PROTOCOL_ERROR ? t('invalidResponse') : loadError === LOAD_TIMEOUT ? t('requestTimeout') : loadError}`),
          h('div', { className: 'cfr-actions' },
            h('button', { type: 'button', className: 'cfr-button', onClick: () => { void load() } }, t('retry')),
          ),
        )
      }

      const readOnly = server.canSave === false
      const savedHostname = comparableHostname(server.config.publicHostname)
      const cleanupTarget = isUsableSavedHostname(savedHostname) ? savedHostname : ''
      const apiTokenConfigured = server.apiTokenConfigured === true
      const apiTokenMissing = !apiTokenConfigured && apiTokenInput.trim() === ''
      const updating = updatePhase !== ''
      const busy = disabling || provisioning || cleaningUp || updating || rowUpdate !== null
      const disabled = readOnly || busy
      const patchForm = (field, value) => {
        setForm((prev) => ({ ...prev, [field]: value }))
      }
      const noticeNode = notice === null
        ? null
        : h('p', {
          className: `cfr-notice ${notice.kind === 'error' ? 'cfr-notice-error' : 'cfr-notice-ok'}`,
          role: notice.kind === 'error' ? 'alert' : 'status',
          'aria-live': notice.kind === 'error' ? 'assertive' : 'polite',
        }, notice.text)

      const submit = async (body, { setBusy, successText }) => {
        if (actionLock.current) return
        const write = beginWrite('config', setBusy)
        const { seq, signal } = write
        setNotice(null)
        try {
          const res = await fetch(API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body),
            signal,
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (!isCurrentWrite(seq)) return
          if (data === null || data.ok !== true) {
            const message = data !== null && data !== undefined && typeof data.error === 'string' ? data.error : `${t('saveFailed')} (HTTP ${res.status})`
            const isPartial = data !== null && data !== undefined && data.partial === true
            const partialList = isPartial ? stringList(data.partialDetails) : []
            const partial = isPartial ? ` ${partialList.join('; ')}` : ''
            if (isPartial) await refreshAfterPartial(seq)
            if (!isCurrentWrite(seq)) return
            setNotice({ kind: 'error', text: `${message}${partial}` })
            return
          }
          if (!validServerData(data)) {
            setNotice({ kind: 'error', text: t('invalidResponse') })
            return
          }
          invalidateGet()
          setApiTokenInput('')
          applyServer(data)
          const trustedWarning = data.trustedHostsCleanup === 'expression-preserved' ? ` ${t('trustedHostsExpressionPreserved')}` : ''
          setNotice({ kind: trustedWarning === '' ? 'ok' : 'error', text: `${successText}${trustedWarning}` })
        } catch (error) {
          if (!isCurrentWrite(seq)) return
          setNotice({ kind: 'error', text: `${t('saveFailed')}: ${errorText(error)}` })
        } finally {
          write.finish()
        }
      }

      const autoProvision = async () => {
        if (disabled || actionLock.current) return
        if (!clockSkewValid(clockSkewText)) {
          setNotice({ kind: 'error', text: t('clockSkewInvalid') })
          return
        }
        const write = beginWrite('provision', setProvisioning)
        const { seq, signal } = write
        setNotice(null)
        try {
          const res = await fetch(PROVISION_API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              config: configFromForm(form, identitiesText, clockSkewText),
              apiToken: apiTokenInput.trim(),
            }),
            signal,
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (!isCurrentWrite(seq)) return
          if (data === null || data.ok !== true) {
            const hasError = data !== null && data !== undefined && typeof data.error === 'string' && data.error.trim() !== ''
            const message = hasError ? data.error : `HTTP ${res.status}`
            const isPartial = data !== null && data !== undefined && data.partial === true
            const partialList = isPartial ? stringList(data.partialDetails) : []
            const partial = isPartial ? ` ${partialList.join('; ')}` : ''
            if (isPartial) await refreshAfterPartial(seq)
            if (!isCurrentWrite(seq)) return
            setNotice({
              kind: 'error',
              text: `${isPartial ? message : `${t('provisionFailed')}: ${message}`}${partial}`
            })
            return
          }
          if (!validServerData(data)) {
            setNotice({ kind: 'error', text: t('invalidResponse') })
            return
          }
          invalidateGet()
          applyServer(data)
          const provision = data.provision ?? {}
          let detailText = t('provisioned')
          if (provision.accessAppReused === true) {
            if (provision.accessPoliciesUnchanged === true) detailText = t('provisionedReused')
            else if (provision.accessPoliciesUpdated === true) detailText = t('provisionedReusedUpdated')
            else detailText = t('provisionedReusedUnknown')
          }
          if (typeof provision.ownerEmail === 'string' && provision.ownerEmail !== '') {
            detailText = `${detailText} ${t('provisionedOwnerEmail')} ${provision.ownerEmail}`
          }
          const trustedWarning = data.trustedHostsCleanup === 'expression-preserved' ? ` ${t('trustedHostsExpressionPreserved')}` : ''
          if (provision.apiTokenSaved === false) {
            setNotice({ kind: 'error', text: `${t('provisionTokenFailed')} ${detailText}${trustedWarning}` })
          } else {
            setApiTokenInput('')
            setNotice({ kind: trustedWarning === '' ? 'ok' : 'error', text: `${detailText}${trustedWarning}` })
          }
        } catch (error) {
          if (!isCurrentWrite(seq)) return
          setNotice({ kind: 'error', text: `${t('provisionFailed')}: ${errorText(error)}` })
        } finally {
          write.finish()
        }
      }

      const disableRemote = () => {
        if (disabled || actionLock.current || server.config.enabled !== true) return
        void submit(
          { config: { ...snapshotFromServer(server.config), enabled: false } },
          { setBusy: setDisabling, successText: t('disabledDone') },
        )
      }

      const cleanup = async () => {
        if (disabled || actionLock.current) return
        const target = cleanupTarget
        if (target === '') return
        if (!confirmDestructive(t('cleanupDeleteConfirm').replace('{hostname}', target))) return
        const write = beginWrite('cleanup', setCleaningUp)
        const { seq, signal } = write
        setNotice(null)
        try {
          const res = await fetch(CLEANUP_API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              deleteCloudflareResources: true,
              hostname: target,
              apiToken: apiTokenInput.trim(),
            }),
            signal,
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (!isCurrentWrite(seq)) return
          if (data === null || data.ok !== true) {
            const hasError = data !== null && data !== undefined && typeof data.error === 'string' && data.error.trim() !== ''
            const message = hasError ? data.error : `${t('cleanupFailed')} (HTTP ${res.status})`
            const isPartial = data !== null && data !== undefined && data.partial === true
            const partialList = isPartial ? stringList(data.partialDetails) : []
            const partial = isPartial ? ` ${partialList.join('; ')}` : ''
            if (isPartial) await refreshAfterPartial(seq)
            if (!isCurrentWrite(seq)) return
            setNotice({
              kind: 'error',
              text: `${isPartial ? message : `${t('cleanupFailed')}: ${message}`}${partial}`
            })
            return
          }
          if (!validServerData(data)) {
            setNotice({ kind: 'error', text: t('invalidResponse') })
            return
          }
          invalidateGet()
          applyServer(data)
          const cleanupResult = data.cleanup ?? {}
          const cleanupErrors = stringList(cleanupResult.errors)
          const accessAppSkipped = typeof cleanupResult.accessAppSkipped === 'string' && cleanupResult.accessAppSkipped !== ''
            ? cleanupResult.accessAppSkipped
            : ''
          const trustedWarning = data.trustedHostsCleanup === 'expression-preserved' ? ` ${t('trustedHostsExpressionPreserved')}` : ''
          if (cleanupErrors.length > 0) {
            // Keep the pasted token so the user can retry directly.
            setNotice({ kind: 'error', text: `${t('cleanupPartialDelete')} ${cleanupErrors.join('; ')}${trustedWarning}` })
          } else if (accessAppSkipped !== '') {
            setApiTokenInput('')
            setNotice({ kind: 'error', text: `${t('cleanupAccessSkipped').replace('{reason}', accessAppSkipped)}${trustedWarning}` })
          } else if (cleanupResult.cloudResourcesDeleted === true) {
            setApiTokenInput('')
            setNotice({ kind: trustedWarning === '' ? 'ok' : 'error', text: `${t('cleanupDeleted')}${trustedWarning}` })
          } else {
            // Never claim success when the server did not confirm the deletion.
            setNotice({ kind: 'error', text: `${t('cleanupFailed')}${trustedWarning}` })
          }
        } catch (error) {
          if (!isCurrentWrite(seq)) return
          setNotice({ kind: 'error', text: `${t('cleanupFailed')}: ${errorText(error)}` })
        } finally {
          write.finish()
        }
      }

      const updatePlugin = async () => {
        if (busy || actionLock.current) return
        actionLock.current = true
        updateSeq.current += 1
        const seq = updateSeq.current
        activeUpdate.current = seq
        setUpdatePhase('updating')
        setNotice({ kind: 'ok', text: t('updatingPlugin') })
        const isCurrent = () => activeUpdate.current === seq && onPage.current === true
        const release = () => {
          const activeController = updateController.current
          updateController.current = null
          if (activeController !== null && typeof activeController.abort === 'function') activeController.abort()
          const timer = updateTimer.current
          updateTimer.current = null
          if (timer !== null) window.clearTimeout(timer)
          if (activeUpdate.current === seq) activeUpdate.current = 0
          actionLock.current = false
          if (onPage.current === true) setUpdatePhase('')
        }
        const controller = new AbortController()
        updateController.current = controller
        let submitTimedOut = false
        const submitTimer = window.setTimeout(() => {
          submitTimedOut = true
          if (typeof controller.abort === 'function') controller.abort()
        }, UPDATE_SUBMIT_TIMEOUT_MS)
        updateTimer.current = submitTimer
        let submitStatus = 0
        let submitData = null
        let pollAuthFailures = 0
        try {
          const res = await fetch(UPDATE_API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
            signal: controller.signal,
          })
          submitStatus = res.status
          try {
            submitData = await res.json()
          } catch {
            submitData = null
          }
        } catch (error) {
          window.clearTimeout(submitTimer)
          if (updateTimer.current === submitTimer) updateTimer.current = null
          if (updateController.current === controller) updateController.current = null
          if (!isCurrent()) return
          release()
          setNotice({
            kind: 'error',
            text: submitTimedOut ? t('requestTimeout') : `${t('pluginUpdateFailed')}: ${errorText(error)}`,
          })
          return
        }
        window.clearTimeout(submitTimer)
        if (updateTimer.current === submitTimer) updateTimer.current = null
        if (updateController.current === controller) updateController.current = null
        if (!isCurrent()) return
        if (!isRecord(submitData) || submitData.ok !== true) {
          release()
          setNotice({ kind: 'error', text: pluginUpdateErrorText(t, submitStatus, submitData) })
          return
        }
        if (submitData.status === 'up-to-date') {
          release()
          clearUpdate()
          setNotice({ kind: 'ok', text: t('pluginUpToDate') })
          return
        }
        const initialBootId = typeof submitData.bootId === 'string' && submitData.bootId !== ''
          ? submitData.bootId
          : (typeof server.bootId === 'string' ? server.bootId : '')
        if (submitStatus !== 202 || initialBootId === '') {
          release()
          setNotice({ kind: 'error', text: `${t('pluginUpdateFailed')} (HTTP ${submitStatus})` })
          return
        }
        setUpdatePhase('reloading')
        setNotice({ kind: 'ok', text: t('reloadingPlugin') })
        const pollStarted = Date.now()
        function schedulePoll() {
          if (!isCurrent()) return
          const timer = window.setTimeout(() => {
            if (updateTimer.current === timer) updateTimer.current = null
            void pollOnce()
          }, UPDATE_RELOAD_POLL_INTERVAL_MS)
          updateTimer.current = timer
        }
        const pollOnce = async () => {
          if (!isCurrent()) return
          if (Date.now() - pollStarted >= UPDATE_RELOAD_TIMEOUT_MS) {
            release()
            setNotice({ kind: 'error', text: t('pluginReloadTimeout') })
            return
          }
          const pollController = new AbortController()
          updateController.current = pollController
          const pollTimer = window.setTimeout(() => {
            if (updateTimer.current === pollTimer) updateTimer.current = null
            if (typeof pollController.abort === 'function') pollController.abort()
          }, UPDATE_RELOAD_POLL_TIMEOUT_MS)
          updateTimer.current = pollTimer
          let response = null
          let failed = false
          try {
            response = await fetchConfig(pollController.signal)
          } catch {
            failed = true
          }
          window.clearTimeout(pollTimer)
          if (updateTimer.current === pollTimer) updateTimer.current = null
          if (updateController.current === pollController) updateController.current = null
          if (!isCurrent()) return
          if (failed || response === null) {
            schedulePoll()
            return
          }
          if (response.status === 401 || response.status === 403) {
            // A reload can briefly lose the session mid-flight; only give up
            // after consecutive auth failures, still bounded by the poll budget.
            pollAuthFailures += 1
            if (pollAuthFailures >= UPDATE_RELOAD_AUTH_RETRY_LIMIT) {
              release()
              setNotice({ kind: 'error', text: t('pluginUpdateAuthRequired') })
              return
            }
            schedulePoll()
            return
          }
          if (response.status === 200) pollAuthFailures = 0
          const payload = response.data
          if (response.status === 200 && isRecord(payload) && payload.ok === true) {
            const reloadStatus = isRecord(payload.reloadStatus) ? payload.reloadStatus : null
            if (reloadStatus?.phase === 'restart-required') {
              release()
              clearUpdate()
              setNotice({ kind: 'error', text: t(restartReasonNoticeKey(reloadStatus.reason)) })
              return
            }
            if (reloadStatus?.phase === 'failed') {
              release()
              setNotice({ kind: 'error', text: t('pluginReloadFailed') })
              return
            }
            if (reloadStatus?.phase === 'reloading') {
              schedulePoll()
              return
            }
            if (reloadStatus?.phase === 'reloaded') {
              release()
              setNotice({ kind: 'ok', text: t('pluginReloaded') })
              if (!reloadRequested.current) {
                reloadRequested.current = true
                window.location?.reload?.()
              }
              return
            }
            const nextBootId = typeof payload.bootId === 'string' ? payload.bootId : ''
            if (nextBootId !== '' && nextBootId !== initialBootId) {
              release()
              setNotice({ kind: 'ok', text: t('pluginReloaded') })
              if (!reloadRequested.current) {
                reloadRequested.current = true
                window.location?.reload?.()
              }
              return
            }
          }
          schedulePoll()
        }
        schedulePoll()
      }

      const setRowNotice = (name, value) => {
        setRowNotices((prev) => ({ ...prev, [name]: value }))
      }

      // Per-row update and hot-reload for one self-authored plugin. It shares
      // the single-flight actionLock/activeUpdate refs (and therefore the
      // leave-page and unmount cleanup chain) with the EasyDSH update banner,
      // but converges only on `pluginUpdates[name]`: it never reads
      // `reloadStatus`, never treats a bootId change as success and never
      // reloads the whole page.
      const updateOwnedPlugin = async (pkg) => {
        if (busy || actionLock.current) return
        actionLock.current = true
        updateSeq.current += 1
        const seq = updateSeq.current
        activeUpdate.current = seq
        setRowUpdate({ name: pkg.name, phase: 'updating' })
        setRowNotice(pkg.name, { kind: 'ok', text: t('updatingPlugin') })
        const isCurrent = () => activeUpdate.current === seq && onPage.current === true
        const release = () => {
          const activeController = updateController.current
          updateController.current = null
          if (activeController !== null && typeof activeController.abort === 'function') activeController.abort()
          const timer = updateTimer.current
          updateTimer.current = null
          if (timer !== null) window.clearTimeout(timer)
          if (activeUpdate.current === seq) activeUpdate.current = 0
          actionLock.current = false
          if (onPage.current === true) setRowUpdate(null)
        }
        const controller = new AbortController()
        updateController.current = controller
        let submitTimedOut = false
        const submitTimer = window.setTimeout(() => {
          submitTimedOut = true
          if (typeof controller.abort === 'function') controller.abort()
        }, UPDATE_SUBMIT_TIMEOUT_MS)
        updateTimer.current = submitTimer
        let submitStatus = 0
        let submitData = null
        let pollAuthFailures = 0
        try {
          const res = await fetch(UPDATE_API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ name: pkg.name }),
            signal: controller.signal,
          })
          submitStatus = res.status
          try {
            submitData = await res.json()
          } catch {
            submitData = null
          }
        } catch (error) {
          window.clearTimeout(submitTimer)
          if (updateTimer.current === submitTimer) updateTimer.current = null
          if (updateController.current === controller) updateController.current = null
          if (!isCurrent()) return
          release()
          setRowNotice(pkg.name, {
            kind: 'error',
            text: submitTimedOut ? t('requestTimeout') : `${t('pluginUpdateFailed')}: ${errorText(error)}`,
          })
          return
        }
        window.clearTimeout(submitTimer)
        if (updateTimer.current === submitTimer) updateTimer.current = null
        if (updateController.current === controller) updateController.current = null
        if (!isCurrent()) return
        if (!isRecord(submitData) || submitData.ok !== true) {
          release()
          setRowNotice(pkg.name, { kind: 'error', text: pluginUpdateErrorText(t, submitStatus, submitData) })
          return
        }
        if (submitData.status === 'up-to-date') {
          release()
          setRowNotice(pkg.name, { kind: 'ok', text: t('pluginUpToDate') })
          return
        }
        if (submitStatus !== 202) {
          release()
          setRowNotice(pkg.name, { kind: 'error', text: `${t('pluginUpdateFailed')} (HTTP ${submitStatus})` })
          return
        }
        setRowUpdate({ name: pkg.name, phase: 'reloading' })
        setRowNotice(pkg.name, { kind: 'ok', text: t('reloadingPlugin') })
        const pollStarted = Date.now()
        function schedulePoll() {
          if (!isCurrent()) return
          const timer = window.setTimeout(() => {
            if (updateTimer.current === timer) updateTimer.current = null
            void pollOnce()
          }, UPDATE_RELOAD_POLL_INTERVAL_MS)
          updateTimer.current = timer
        }
        const pollOnce = async () => {
          if (!isCurrent()) return
          if (Date.now() - pollStarted >= UPDATE_RELOAD_TIMEOUT_MS) {
            release()
            setRowNotice(pkg.name, { kind: 'error', text: t('pluginReloadTimeout') })
            return
          }
          const pollController = new AbortController()
          updateController.current = pollController
          const pollTimer = window.setTimeout(() => {
            if (updateTimer.current === pollTimer) updateTimer.current = null
            if (typeof pollController.abort === 'function') pollController.abort()
          }, UPDATE_RELOAD_POLL_TIMEOUT_MS)
          updateTimer.current = pollTimer
          let response = null
          let failed = false
          try {
            response = await fetchConfig(pollController.signal)
          } catch {
            failed = true
          }
          window.clearTimeout(pollTimer)
          if (updateTimer.current === pollTimer) updateTimer.current = null
          if (updateController.current === pollController) updateController.current = null
          if (!isCurrent()) return
          if (failed || response === null) {
            schedulePoll()
            return
          }
          if (response.status === 401 || response.status === 403) {
            pollAuthFailures += 1
            if (pollAuthFailures >= UPDATE_RELOAD_AUTH_RETRY_LIMIT) {
              release()
              setRowNotice(pkg.name, { kind: 'error', text: t('pluginUpdateAuthRequired') })
              return
            }
            schedulePoll()
            return
          }
          if (response.status === 200) pollAuthFailures = 0
          const payload = response.data
          if (response.status === 200 && isRecord(payload) && payload.ok === true) {
            const updates = isRecord(payload.pluginUpdates) ? payload.pluginUpdates : null
            const status = updates === null ? null : updates[pkg.name]
            if (isRecord(status) && status.phase === 'restart-required') {
              release()
              setRowNotice(pkg.name, { kind: 'error', text: t(restartReasonNoticeKey(status.reason)) })
              return
            }
            if (isRecord(status) && status.phase === 'failed') {
              release()
              setRowNotice(pkg.name, { kind: 'error', text: t('pluginReloadFailed') })
              return
            }
            if (isRecord(status) && status.phase === 'reloaded') {
              release()
              const after = typeof status.after === 'string' && status.after !== '' ? status.after : ''
              if (after !== '') setPluginVersion(pkg.name, after)
              setRowNotice(pkg.name, { kind: 'ok', text: t('ownedPluginReloaded') })
              void refreshPlugins()
              return
            }
            // `reloading`, a missing entry and any unknown phase keep polling.
          }
          schedulePoll()
        }
        schedulePoll()
      }

      const pluginRowNotice = (name) => {
        const rowNotice = rowNotices[name]
        if (rowNotice === undefined) return null
        return h('p', {
          className: `cfr-notice ${rowNotice.kind === 'error' ? 'cfr-notice-error' : 'cfr-notice-ok'}`,
          role: rowNotice.kind === 'error' ? 'alert' : 'status',
          'aria-live': rowNotice.kind === 'error' ? 'assertive' : 'polite',
        }, rowNotice.text)
      }

      const pluginRow = (pkg) => {
        const rowPhase = rowUpdate !== null && rowUpdate.name === pkg.name ? rowUpdate.phase : ''
        const actionLabel = rowPhase === 'reloading'
          ? t('reloadingPlugin')
          : rowPhase === 'updating'
            ? t('updatingPlugin')
            : t('ownedPluginUpdateAction')
        return h('div', { className: 'cfr-plugin-row', key: pkg.name },
          h('div', { className: 'cfr-plugin-row-head' },
            h('span', { className: 'cfr-plugin-name' }, pkg.name),
            h('span', { className: 'cfr-plugin-versions' },
              `${t('ownedPluginInstalled')} ${pkg.version || t('ownedPluginVersionUnknown')} · ${t('ownedPluginLatest')} ${pkg.latest || t('ownedPluginVersionUnknown')}`,
            ),
          ),
          h('div', { className: 'cfr-actions' },
            h('button', {
              type: 'button',
              className: 'cfr-button',
              disabled: busy,
              onClick: () => { void updateOwnedPlugin(pkg) },
            }, actionLabel),
          ),
          pluginRowNotice(pkg.name),
        )
      }

      const currentHostname = comparableHostname(form.publicHostname)
      const hostHint = currentHostname === ''
        ? t('publicHostnameHint')
        : `${t('publicHostnameHint')} ${server.hostTrusted === true && currentHostname === savedHostname ? t('hostTrusted') : t('hostAutoTrust')}`

      return h('div', { className: 'cfr-root' },
        h('style', null, STYLE),
        readOnly
          ? h('p', { className: 'cfr-readonly', role: 'status' },
            t('readOnlyRemote'),
            server.localOrigin ? ` ${server.localOrigin}` : '',
          )
          : null,
        updateBanner(t, update, {
          updatePhase,
          busy,
          onUpdate: () => { void updatePlugin() },
        }),
        h('section', { className: 'cfr-section', 'aria-labelledby': 'cfr-guide-heading' },
          h('h4', { className: 'cfr-section-title', id: 'cfr-guide-heading' }, t('sectionGuide')),
          h('div', { className: 'cfr-panel cfr-guide' },
            h('p', { className: 'cfr-guide-intro' }, t('guideIntro')),
            h('ol', { className: 'cfr-steps' },
              h('li', null, t('guideStep1')),
              h('li', null, t('guideStep2')),
              h('li', null, t('guideStep3')),
            ),
            h('div', { className: 'cfr-links' },
              h('a', { className: 'cfr-link', href: PREP_URL, target: '_blank', rel: 'noreferrer' }, t('guideLink')),
            ),
          ),
        ),
        h('section', { className: 'cfr-section', 'aria-labelledby': 'cfr-auto-heading' },
          h('h4', { className: 'cfr-section-title', id: 'cfr-auto-heading' }, t('sectionAuto')),
          h('div', { className: 'cfr-panel' },
            h('p', { className: 'cfr-hint', style: { paddingTop: '12px' } }, t('autoIntro')),
            h(TextField, {
              label: t('publicHostname'),
              id: 'cfr-public-hostname',
              hint: hostHint,
              hintId: 'cfr-hostname-hint',
              value: form.publicHostname,
              disabled,
              placeholder: 'dsh.example.com',
              onChange: (value) => { patchForm('publicHostname', value) },
            }),
            h(Field, { label: t('apiToken'), htmlFor: 'cfr-api-token', hint: t('apiTokenHint'), hintId: 'cfr-api-token-hint' },
              h('input', {
                className: 'cfr-input',
                id: 'cfr-api-token',
                type: 'password',
                value: apiTokenInput,
                disabled,
                autoComplete: 'new-password',
                spellCheck: false,
                placeholder: apiTokenConfigured ? t('apiTokenPlaceholderKeep') : t('apiTokenPlaceholderEmpty'),
                'aria-describedby': 'cfr-api-token-hint',
                onChange: (event) => { setApiTokenInput(event.target.value) },
              }),
            ),
            h('div', { className: 'cfr-actions' },
              h('button', {
                type: 'button',
                className: 'cfr-button',
                disabled: disabled || apiTokenMissing,
                'aria-describedby': apiTokenMissing ? 'cfr-api-token-needed' : undefined,
                onClick: () => { void autoProvision() },
              }, provisioning ? t('provisioning') : t('provision')),
            ),
            apiTokenMissing
              ? h('p', { className: 'cfr-hint', id: 'cfr-api-token-needed', style: { paddingBottom: '12px' } }, t('apiTokenNeeded'))
              : null,
          ),
        ),
        h('section', { className: 'cfr-section', 'aria-labelledby': 'cfr-cleanup-heading' },
          h('h4', { className: 'cfr-section-title', id: 'cfr-cleanup-heading' }, t('sectionCleanup')),
          h('div', { className: 'cfr-panel' },
            h('p', { className: 'cfr-hint', style: { paddingTop: '12px' } }, t('cleanupHint')),
            cleanupTarget === ''
              ? h('p', { className: 'cfr-hint', id: 'cfr-cleanup-hostname-hint', style: { paddingBottom: '12px' } }, t('cleanupNeedsHostname'))
              : null,
            h('div', { className: 'cfr-actions', style: { paddingBottom: '12px' } },
              h('button', {
                type: 'button',
                className: 'cfr-button cfr-button-secondary',
                disabled: disabled || disabling || server.config.enabled !== true,
                onClick: () => { void disableRemote() },
              }, disabling ? t('disabling') : t('disable')),
              h('button', {
                type: 'button',
                className: 'cfr-button cfr-button-secondary',
                disabled: disabled || cleaningUp || cleanupTarget === '',
                'aria-describedby': cleanupTarget === '' ? 'cfr-cleanup-hostname-hint' : undefined,
                onClick: () => { void cleanup() },
              }, cleaningUp ? t('cleaning') : t('cleanup')),
            ),
          ),
        ),
        ownedPlugins.length > 0
          ? h('section', { className: 'cfr-section', 'aria-labelledby': 'cfr-owned-plugins-heading' },
            h('h4', { className: 'cfr-section-title', id: 'cfr-owned-plugins-heading' }, t('sectionOwnedPlugins')),
            h('div', { className: 'cfr-panel' },
              h('p', { className: 'cfr-hint', style: { paddingTop: '12px' } }, t('ownedPluginsIntro')),
              ownedPlugins.map(pluginRow),
            ),
          )
          : null,
        noticeNode,
      )
    }


    // Composer newline button (`conversation.input.right`, Web only). Mobile Web
    // soft keyboards send a plain Enter for 「换行」, while the DSH Web composer
    // hard-binds Enter to submit (`fixed.send`; only Shift+Enter wraps), so phone
    // and tablet users reaching DSH through EasyDSH need a button that inserts a
    // newline without sending. It inserts exactly one `\n` at the draft caret
    // through DSH's own composer shell (`shell.paste`, never `submit`), and
    // renders nothing on DSH Desktop (Electron exposes `globalThis.dshDesktop`).
    const NEWLINE_CSS = String.raw`
.easydsh-composer-newline {
  order: 1;
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 32px;
  height: 32px;
  min-width: 32px;
  padding: 0;
  margin: 0;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 10%, transparent);
  color: var(--dsw-alias-state-business-primary, #2f5fd0);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
  transition: background-color 120ms ease, transform 80ms ease;
}
.easydsh-composer-newline svg { display: block; }
.easydsh-composer-newline:hover { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 16%, transparent); }
.easydsh-composer-newline:active { transform: scale(0.94); }
.easydsh-composer-newline:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 22%, transparent); }
`

    function isWebComposerShell() {
      return typeof globalThis !== 'undefined' && !('dshDesktop' in globalThis)
    }

    function composerShellOf(ctx, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      const read = (name) => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])
      const sessions = read('sessions')
      const actx = typeof sessions?.scope === 'function' ? sessions.scope(sessionId) : undefined
      if (!actx) return undefined
      const conversation = typeof actx.get === 'function' ? actx.get('conversation') : undefined
      const input = conversation?.input ?? read('conversation')?.input
      return typeof input?.for === 'function' ? input.for(actx) : undefined
    }

    function insertComposerNewline(ctx, sessionId) {
      const shell = composerShellOf(ctx, sessionId)
      if (!shell) return false
      if (typeof shell.paste !== 'function') {
        shell.notify?.('error', '当前无法插入换行：宿主版本不支持')
        return false
      }
      if (typeof shell.draftInitializationBlocked === 'function' && shell.draftInitializationBlocked()) {
        shell.notify?.('error', '当前无法插入换行：输入框只读或正在发送')
        return false
      }
      if (typeof shell.sessionAcceptsInsertion === 'function' && shell.sessionAcceptsInsertion() === false) {
        shell.notify?.('error', '当前无法插入换行：会话不可编辑')
        return false
      }
      shell.paste('\n')
      shell.focus?.()
      return true
    }

    function NewlineButton(props) {
      const insertNewline = props?.insertNewline
      if (typeof insertNewline !== 'function' || !isWebComposerShell()) return null
      return h(React.Fragment, null,
        h('style', null, NEWLINE_CSS),
        h('button', {
          type: 'button',
          className: 'easydsh-composer-newline',
          'data-easydsh-newline': '',
          'aria-label': '插入换行',
          title: '插入换行',
          onMouseDown: (event) => { event?.preventDefault?.() },
          onClick: (event) => {
            event?.preventDefault?.()
            insertNewline()
          },
        }, h('svg', { width: 16, height: 16, viewBox: '0 0 18 18', fill: 'none', 'aria-hidden': 'true' },
          h('path', { d: 'M13.5 4.5v5a3 3 0 0 1-3 3H4.8', stroke: 'currentColor', strokeWidth: '1.7', strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('path', { d: 'm7.4 9.6-2.8 2.9 2.8 2.9', stroke: 'currentColor', strokeWidth: '1.7', strokeLinecap: 'round', strokeLinejoin: 'round' }),
        )),
      )
    }

    // Session delete context menu (`contextMenus` session contribution, Web and
    // Desktop alike). Mounted as a child plugin that waits for `contextMenus`,
    // so DSH hosts without it keep the settings page and composer button active.
    function readService(ctx, name) {
      return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]
    }

    function isObservable(value) {
      return value !== null && typeof value === 'object'
        && typeof value.subscribe === 'function' && typeof value.getSnapshot === 'function'
    }

    const DELETE_SESSION_ERROR_KEYS = {
      'session-in-use': 'deleteSessionInUse',
      'session-not-found': 'deleteSessionNotFound',
      'session-delete-subagent': 'deleteSessionSubagent',
      'delete-unsupported': 'deleteSessionUnsupported',
      'session-release-timeout': 'deleteSessionTimeout',
      'session-delete-failed': 'deleteSessionPartialFailed',
      'owner-only': 'deleteSessionOwnerOnly',
      'workspace-unavailable': 'deleteSessionUnavailable',
    }

    function deleteSessionErrorText(t, status, data) {
      const code = data !== null && data !== undefined && typeof data.code === 'string' ? data.code : ''
      if (Object.hasOwn(DELETE_SESSION_ERROR_KEYS, code)) return t(DELETE_SESSION_ERROR_KEYS[code])
      const hasError = data !== null && data !== undefined && typeof data.error === 'string' && data.error.trim() !== ''
      return hasError ? `${t('deleteSessionFailed')}: ${data.error.trim()}` : `${t('deleteSessionFailed')} (HTTP ${status})`
    }

    async function refreshSessionsQuietly(ctx) {
      const sessions = readService(ctx, 'sessions')
      if (typeof sessions?.refresh !== 'function') return false
      try {
        await sessions.refresh()
        return true
      } catch {
        return false
      }
    }

    function registerSessionDeleteMenu(menuCtx) {
      const locale = readService(menuCtx, 'locale')
      const t = typeof locale?.bind === 'function' ? locale.bind(NS) : (key) => key
      const deletingSessions = new Set()
      const canDelete = (sessionId) => {
        const workspaces = readService(menuCtx, 'workspaces')
        const archived = workspaces?.list?.getSnapshot?.()?.archivedSessionIds?.includes?.(sessionId) === true
        const remoteAccess = readService(menuCtx, 'remoteAccess')
        if (typeof remoteAccess?.source === 'function') {
          const action = archived ? 'workspace/unarchiveSession' : 'workspace/archiveSession'
          if (remoteAccess.source('session', sessionId, action)?.getSnapshot?.() === false) return false
        }
        return true
      }
      const deleteSession = async (target) => {
        const sessionId = target.sessionId
        if (deletingSessions.has(sessionId)) return
        const title = trimOrEmpty(target.displayTitle) || sessionId
        if (!confirmDestructive(t('deleteSessionConfirm').replace('{title}', title))) return
        deletingSessions.add(sessionId)
        const controller = new AbortController()
        let timedOut = false
        const timer = window.setTimeout(() => {
          timedOut = true
          if (typeof controller.abort === 'function') controller.abort()
        }, WRITE_TIMEOUT_DELETE_SESSION_MS)
        try {
          const res = await fetch(DELETE_SESSION_API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ sessionId }),
            signal: controller.signal,
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (!res.ok || data === null || data.ok !== true) {
            if (timedOut) {
              menuCtx.contextMenus.notify(t('deleteSessionRequestTimeout'), false)
              return
            }
            const code = data !== null && data !== undefined && typeof data.code === 'string' ? data.code : ''
            if (code === 'session-not-found' || code === 'session-delete-failed') await refreshSessionsQuietly(menuCtx)
            menuCtx.contextMenus.notify(deleteSessionErrorText(t, res.status, data), false)
            return
          }
          // The Host does not emit `api-session/removed` for a cold session, so
          // refresh the Host-authoritative list right away to drop the row.
          const refreshed = await refreshSessionsQuietly(menuCtx)
          menuCtx.contextMenus.notify(t(refreshed ? 'deleteSessionSuccess' : 'deleteSessionRefreshFailed'), refreshed)
        } catch (error) {
          if (timedOut || error?.name === 'AbortError' || controller.signal.aborted) {
            menuCtx.contextMenus.notify(t('deleteSessionRequestTimeout'), false)
            return
          }
          menuCtx.contextMenus.notify(`${t('deleteSessionFailed')}: ${errorText(error)}`, false)
        } finally {
          window.clearTimeout(timer)
          deletingSessions.delete(sessionId)
        }
      }
      menuCtx.effect(() => menuCtx.contextMenus.register({
        id: 'easydsh.session.delete',
        target: 'session',
        order: 700,
        observe: ({ sessionId }) => {
          const sessions = readService(menuCtx, 'sessions')
          const workspaces = readService(menuCtx, 'workspaces')
          const remoteAccess = readService(menuCtx, 'remoteAccess')
          const sources = [locale, sessions?.list, workspaces?.list]
          if (typeof remoteAccess?.source === 'function') {
            sources.push(
              remoteAccess.source('session', sessionId, 'workspace/archiveSession'),
              remoteAccess.source('session', sessionId, 'workspace/unarchiveSession'),
            )
          }
          return sources.filter(isObservable)
        },
        resolve: (target) => {
          if (typeof target?.sessionId !== 'string' || target.sessionId === '') return []
          const sessionId = target.sessionId
          if (!canDelete(sessionId)) return []
          const sessions = readService(menuCtx, 'sessions')
          const summary = sessions?.list?.getSnapshot?.()?.byId?.[sessionId]
          if (summary?.blank === true || summary?.origin === 'subagent' || summary?.origin === 'side') return []
          return [{
            id: 'easydsh.delete',
            label: t('deleteSession'),
            icon: { key: 'workspace.delete' },
            danger: true,
            afterContent: true,
            separatorBefore: true,
            disabled: summary?.running === true || deletingSessions.has(sessionId),
            failureLabel: t('deleteSessionFailed'),
            run: () => deleteSession(target),
          }]
        },
      }), 'easydsh: session delete menu')
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'easydsh: locale')
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: BUNDLE_KEY,
          locale: NS,
        }, CloudflareRemoteSettings))
        // `conversation.input.right` is a session-scoped list slot; `inject(sessionId)`
        // resolves the session's composer shell lazily on click (insert at caret, never submit).
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'easydsh-newline',
          order: 90,
          inject: (sessionId) => ({ insertNewline: () => insertComposerNewline(ctx, sessionId) }),
        }, NewlineButton))
        if (typeof ctx.plugin === 'function') {
          ctx.plugin({ name: 'easydsh-session-delete-menu', inject: ['contextMenus'], apply: registerSessionDeleteMenu })
        }
      },
    }
  },
})

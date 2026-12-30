/**
 * Host admin half of the Cloudflare remote access plugin.
 *
 * It outlives the main plugin's config reloads and serves the settings page's
 * JSON API: read state, save configuration, store or clear the Tunnel token in
 * DSH Credentials, add the public hostname to connection.trustedHosts, report
 * whether a newer EasyDSH exists on GitHub (`/update`, a reminder only), report
 * each self-authored plugin's upstream latest version (`/package-updates`, a
 * reminder only), and expose the global maintenance panel (`/maintenance`,
 * `/restart`).
 * Saving is allowed only on a direct (non-Cloudflare) request because a main
 * plugin reload restarts cloudflared and would cut a request arriving through
 * the tunnel.
 */
import { randomUUID } from 'node:crypto'
import { spawn as spawnProcess } from 'node:child_process'
import { chmodSync, closeSync, existsSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import {
  CLOUDFLARE_API_TOKEN_REF,
  MAX_CLOCK_SKEW_SECONDS,
  normalizeConfig,
  normalizePublicHostname,
  TUNNEL_TOKEN_REF,
} from './config.js'
import {
  cleanupCloudflare,
  CloudflareApiError,
  createCloudflareClient,
  normalizeCloudflareApiToken,
  provisionCloudflare,
} from './cloudflare.js'
import { errorMessage } from './errors.js'
import {
  acquireRestartLock,
  abortRestartLock,
  defaultRestartState,
  listOwnedPackages,
  probeDshBusy,
  readRestartStatusFile,
  readRestartSummary,
  releaseRestartLock,
  resolveHelperScript,
  resolveProfileDir,
  restartLockActive,
  RESTART_COOLDOWN_MS,
  RESTART_MODES,
  sanitizeRestartStatus,
} from './restart-control.js'
import {
  buildRestartBusyMarker,
  buildRestartStatus,
  isPackageName,
  looksLikeDesktopApp,
  resolveAppExecutable,
  RESTART_LOG_FILENAME,
  RESTART_PLATFORMS,
  resolveBundledPnpm,
  sanitizeHelperEnv,
  writeRestartBusyMarker,
  writeRestartStatus,
} from '../scripts/lifecycle-core.mjs'
import { createPackageUpdatesChecker, createUpdateChecker } from './update-check.js'

export const name = 'easydsh-admin'
export const inject = ['webServer', 'configEditor', 'credentials']

/**
 * Identity of this Host boot. Module-level on purpose: reloading the admin
 * plugin (config reload) must not change it, so the settings page only treats a
 * different `bootId` as a real DSH restart.
 */
export const BOOT_ID = randomUUID()

/** Route prefix of the settings page API. */
export const API_PREFIX = '/easydsh/api'
const MAX_BODY_BYTES = 64 * 1024
const MAX_TOKEN_LENGTH = 16 * 1024
const MAX_API_TOKEN_LENGTH = 4096
const MAX_SESSION_ID_LENGTH = 256
// DSH workspace deletion errors are mapped by name/code literal so this plugin
// stays free of @deepseek-ai/* imports and never forwards raw host messages.
const SESSION_DELETE_ERROR_MAP = {
  WorkspaceUnknownSessionError: { statusCode: 404, code: 'session-not-found', error: '找不到该会话，可能已被删除。' },
  WorkspaceSessionDeleteOriginError: { statusCode: 409, code: 'session-delete-subagent', error: '子代理会话不能单独删除，请删除创建它的父会话。' },
  WorkspaceSessionDeleteUnsupportedError: { statusCode: 501, code: 'delete-unsupported', error: '当前会话存储后端不支持删除会话。' },
  WorkspaceSessionReleaseTimeoutError: { statusCode: 504, code: 'session-release-timeout', error: '释放会话占用超时，请稍后重试。' },
  SessionAlreadyOwnedError: { statusCode: 409, code: 'session-in-use', error: '该会话当前处于活跃占用状态，暂时无法删除。请在重启 DSH 后再试。' },
  WorkspaceSessionDeleteFailedError: { statusCode: 500, code: 'session-delete-failed', error: '删除会话未能完全完成，部分历史或记录可能仍存在，请刷新列表核对。' },
}
// Cordis FiberState.ACTIVE; DSH's config-editor uses the same numeric check.
const FIBER_STATE_ACTIVE = 2
/** How often the Host refreshes the busy marker while it holds the restart lock. */
const RESTART_BUSY_POLL_MS = 5000

// Instance-level TTL caches must survive across requests, so the checkers live
// at module scope rather than being created per request.
const updateChecker = createUpdateChecker()
const packageUpdatesChecker = createPackageUpdatesChecker()

class AdminError extends Error {
  constructor(message, statusCode = 400, code = 'invalid-request', extra = {}) {
    super(message)
    this.name = 'AdminError'
    this.statusCode = statusCode
    this.code = code
    Object.assign(this, extra)
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param peer - admitted DSH Peer; only the owner principal may manage settings. */
export function isOwnerPeer(peer) {
  return peer !== null && typeof peer === 'object' && peer.principal?.kind === 'owner'
}

/**
 * Whether the request arrived through the Cloudflare edge (or names the public
 * hostname). Saving then would terminate the tunnel carrying this request.
 * @param headers - request headers object.
 * @param publicHostname - configured public hostname, if known.
 * @param remoteAddress - socket peer address, if known.
 */
function bareHost(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  const withoutPort = raw.replace(/:\d+$/, '')
  return withoutPort.endsWith('.') ? withoutPort.slice(0, -1) : withoutPort
}

function isLoopbackAddress(address) {
  const raw = typeof address === 'string' ? address.trim().toLowerCase() : ''
  if (raw === '' || raw === 'localhost' || raw === '::1' || raw === '[::1]') return true
  return /^127(?:\.\d{1,3}){3}$/.test(raw) || /^::ffff:127(?:\.\d{1,3}){3}$/.test(raw)
}

export function isViaCloudflare(headers, publicHostname = '', remoteAddress = '') {
  const h = isRecord(headers) ? headers : {}
  if (h['cf-ray'] !== undefined || h['cf-connecting-ip'] !== undefined || h['cf-access-jwt-assertion'] !== undefined) return true
  const host = bareHost(h.host)
  const name = canonicalHostnameOrEmpty(publicHostname)
  if (name !== '' && host === name) return true
  return typeof remoteAddress === 'string' && remoteAddress.trim() !== '' && !isLoopbackAddress(remoteAddress)
}

/**
 * Whether DSH's Host fence already accepts this public hostname through one of
 * its trusted authorities. This mirrors DSH's own bare-authority comparison:
 * case is insignificant, a port-less entry matches any port, while an explicit
 * port is judged under the Web profile's plain-HTTP protocol.
 * @param trustedHosts - effective connection.trustedHosts.
 * @param publicHostname - configured bare public hostname.
 */
export function isPublicHostTrusted(trustedHosts, publicHostname) {
  const target = typeof publicHostname === 'string' ? publicHostname.trim().toLowerCase() : ''
  if (target === '' || !Array.isArray(trustedHosts)) return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${target}`)
  } catch {
    return false
  }
  if (hostUrl.hostname !== target) return false
  return trustedHosts.some((entry) => {
    if (typeof entry !== 'string') return false
    let entryUrl
    try {
      entryUrl = new URL(`http://${entry.trim()}`)
    } catch {
      return false
    }
    if (entryUrl.username !== '' || entryUrl.password !== '' || entryUrl.pathname !== '/' || entryUrl.search !== '' || entryUrl.hash !== '') return false
    let alternate
    try {
      alternate = new URL(`${entryUrl.protocol === 'http:' ? 'https:' : 'http:'}//${entry.trim()}`)
    } catch {
      return false
    }
    const hasExplicitPort = entryUrl.port !== '' || alternate.port !== ''
    return !hasExplicitPort && entryUrl.hostname === hostUrl.hostname
  })
}

/**
 * Safely project a raw config into the values the form consumes. Bad types
 * never escape: they fall back to defaults so a broken YAML can be repaired
 * from the settings page.
 * @param source - raw or effective plugin config.
 */
export function projectConfig(source) {
  const src = isRecord(source) ? source : {}
  const string = (key) => (typeof src[key] === 'string' ? src[key] : '')
  const allowedIdentities = Array.isArray(src.allowedIdentities)
    ? src.allowedIdentities.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
    : []
  return {
    enabled: src.enabled === true,
    publicHostname: string('publicHostname'),
    teamDomain: string('teamDomain'),
    audience: string('audience'),
    allowedIdentities,
    clockSkewSeconds: typeof src.clockSkewSeconds === 'number' && Number.isFinite(src.clockSkewSeconds)
      && src.clockSkewSeconds >= 0 && src.clockSkewSeconds <= MAX_CLOCK_SKEW_SECONDS ? src.clockSkewSeconds : 30,
  }
}

/**
 * Validate and normalize the form payload (a complete replacement of the
 * editable fields). Returns only fields the form owns.
 * @param input - body.config from the settings page.
 */
export function sanitizeUiConfig(input) {
  if (!isRecord(input)) throw new AdminError('config 必须是对象', 400, 'invalid-config')
  if (typeof input.enabled !== 'boolean') throw new AdminError('enabled 必须是布尔值', 400, 'invalid-config')
  const strings = ['publicHostname', 'teamDomain', 'audience']
  for (const key of strings) {
    if (input[key] !== undefined && typeof input[key] !== 'string') {
      throw new AdminError(`${key} 必须是字符串`, 400, 'invalid-config')
    }
  }
  if (!Array.isArray(input.allowedIdentities) || input.allowedIdentities.some((item) => typeof item !== 'string')) {
    throw new AdminError('allowedIdentities 必须是字符串数组', 400, 'invalid-config')
  }
  const skew = input.clockSkewSeconds === undefined ? 30 : input.clockSkewSeconds
  if (typeof skew !== 'number' || !Number.isFinite(skew) || skew < 0 || skew > MAX_CLOCK_SKEW_SECONDS) {
    throw new AdminError('clockSkewSeconds 必须是 0–120 之间的数字', 400, 'invalid-config')
  }
  return {
    enabled: input.enabled,
    publicHostname: typeof input.publicHostname === 'string' ? input.publicHostname.trim() : '',
    teamDomain: typeof input.teamDomain === 'string' ? input.teamDomain.trim() : '',
    audience: typeof input.audience === 'string' ? input.audience.trim() : '',
    allowedIdentities: [...new Set(input.allowedIdentities.map((item) => item.trim()).filter(Boolean))],
    clockSkewSeconds: skew,
  }
}

function entryConfig(entry) {
  if (entry === undefined) return {}
  const effective = entry.fiber?.effectiveConfig
  if (isRecord(effective)) return effective
  return isRecord(entry.options?.config) ? entry.options.config : {}
}

function rawConfig(entry) {
  return isRecord(entry?.options?.config) ? entry.options.config : {}
}

function effectiveTrustedHosts(connection) {
  const value = connection?.fiber?.effectiveConfig?.trustedHosts
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : undefined
}

function managedAccessAppIdOf(entry) {
  const raw = rawConfig(entry)
  return typeof raw.managedAccessAppId === 'string' ? raw.managedAccessAppId.trim() : ''
}

function normalizeManagedTrustedHosts(value) {
  if (!Array.isArray(value)) return []
  const hosts = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const host = item.trim().toLowerCase().replace(/\.$/, '')
    if (host === '' || host.includes('/') || host.includes(':')) continue
    if (!hosts.includes(host)) hosts.push(host)
  }
  return hosts
}

function managedTrustedHostsOf(entry) {
  return normalizeManagedTrustedHosts(rawConfig(entry).managedTrustedHosts)
}

// Only a bare hostname entry can belong to the plugin; entries with ports,
// paths or non-strings are never removed as owned.
function trustedHostEntryKey(entry) {
  if (typeof entry !== 'string') return ''
  const raw = entry.trim().toLowerCase()
  if (raw === '' || raw.includes(':') || raw.includes('/')) return ''
  return raw.endsWith('.') ? raw.slice(0, -1) : raw
}

function canonicalHostnameOrEmpty(value) {
  try {
    return normalizePublicHostname(value)
  } catch {
    return ''
  }
}

// Server-trusted internal config fields (never taken from body.config).
function sanitizeInternalPatch(input) {
  if (!isRecord(input)) return {}
  const patch = {}
  if (typeof input.managedAccessAppId === 'string') patch.managedAccessAppId = input.managedAccessAppId.trim()
  if (input.managedTrustedHosts !== undefined) patch.managedTrustedHosts = normalizeManagedTrustedHosts(input.managedTrustedHosts)
  return patch
}

function findEntries(ctx) {
  let entries = []
  try {
    entries = ctx.configEditor.entries()
  } catch {
    entries = []
  }
  const main = entries.find((entry) => entry.options?.id === 'easydsh')
  const connection = entries.find((entry) => entry.options?.id === 'connection' && entry.options?.name === '@deepseek-ai/dsh-client-connection')
    ?? entries.find((entry) => entry.options?.id === 'connection')
  return { main, connection }
}

function sourceFromDescribe(info) {
  if (info?.configured !== true) return null
  if (info.source === 'file') return 'stored'
  return typeof info.source === 'string' && info.source !== '' ? info.source : 'env'
}

/**
 * Read whether a Tunnel token is available and where it comes from.
 * @param credentials - DSH credentials service.
 * @returns tokenSource: stored/env/project-env/user-env/null.
 */
export async function getTokenState(credentials) {
  let info
  try {
    info = await credentials.describe(TUNNEL_TOKEN_REF)
  } catch (error) {
    throw new AdminError(`读取 DSH Credentials 失败：${errorMessage(error)}`, 500, 'credentials-error')
  }
  const described = sourceFromDescribe(info)
  return described !== null
    ? { tokenConfigured: true, tokenSource: described }
    : { tokenConfigured: false, tokenSource: null }
}

async function getApiTokenState(credentials, { strict = false } = {}) {
  try {
    const info = await credentials.describe(CLOUDFLARE_API_TOKEN_REF)
    const described = sourceFromDescribe(info)
    return { configured: described !== null, stored: described === 'stored', source: described }
  } catch (error) {
    if (strict) {
      throw new AdminError(`读取 DSH Credentials 失败：${errorMessage(error)}`, 500, 'credentials-error')
    }
    // The API token is optional state for the UI; a describe failure must not
    // make the main config endpoint or a successful save response unreadable.
    return { configured: false, stored: false, source: null }
  }
}

async function snapshotStoredApiToken(ctx) {
  const state = await getApiTokenState(ctx.credentials, { strict: true })
  if (!state.stored) return { stored: false, value: undefined }
  let hit
  try {
    hit = await ctx.credentials.resolve(CLOUDFLARE_API_TOKEN_REF)
  } catch (error) {
    throw new AdminError(`读取 DSH Credentials 中的 Cloudflare API Token 失败：${errorMessage(error)}`, 500, 'credentials-error')
  }
  const value = typeof hit?.value === 'string' ? hit.value : undefined
  if (value === undefined) {
    throw new AdminError('无法读取已保存的 Cloudflare API Token，不能安全修改', 500, 'credentials-error')
  }
  return { stored: true, value }
}

/** Resolve the profile directory from admin options (or the running install). */
function restartProfileDirFromOptions(options) {
  const opts = isRecord(options) ? options : {}
  if ('profileDir' in opts) return opts.profileDir
  return resolveProfileDir({
    moduleUrl: opts.moduleUrl ?? import.meta.url,
    env: opts.env ?? process.env,
    exists: typeof opts.exists === 'function' ? opts.exists : existsSync,
    ...(opts.home === undefined ? {} : { home: opts.home }),
  })
}

/**
 * Read the global maintenance panel state: whether this platform can restart
 * DSH at all, this boot's helper status (other boots are never shown), the
 * boot-independent outcome of the last restart (so a new Host process can still
 * explain a restart that never finished) and the profile's own
 * `github:chenpey/...` plugin dependencies that can be updated. No field ever
 * carries a path.
 */
function describeMaintenance(options = {}) {
  const opts = isRecord(options) ? options : {}
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform
  const profileDir = restartProfileDirFromOptions(opts)
  const readFile = typeof opts.readFile === 'function' ? opts.readFile : undefined
  const restart = sanitizeRestartStatus(
    readRestartStatusFile(profileDir, readFile),
    BOOT_ID,
  )
  const lastRestart = readRestartSummary(profileDir, readFile)
  return {
    ok: true,
    platformCanRestart: RESTART_PLATFORMS.includes(platform),
    bootId: BOOT_ID,
    restart,
    lastRestart,
    packages: ownedPackagesFromOptions(opts),
  }
}

/**
 * The profile's own `github:chenpey/...` plugin dependencies, resolved through
 * the same injected profile/io options as the maintenance panel.
 * @returns [{ name, version, spec, updatable }]
 */
function ownedPackagesFromOptions(options) {
  const opts = isRecord(options) ? options : {}
  const readFile = typeof opts.readFile === 'function' ? opts.readFile : undefined
  return listOwnedPackages(restartProfileDirFromOptions(opts), {
    ...(typeof opts.exists === 'function' ? { exists: opts.exists } : {}),
    ...(readFile === undefined ? {} : { readFile }),
  })
}

async function describeState(ctx, headers, remoteAddress = '', { strictApiToken = false, restart = {} } = {}) {
  const { main, connection } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 easydsh 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const effective = entryConfig(main)
  const config = projectConfig(effective)
  const apiTokenState = await getApiTokenState(ctx.credentials, { strict: strictApiToken })
  const token = await getTokenState(ctx.credentials)
  const trusted = effectiveTrustedHosts(connection)
  const hostTrusted = isPublicHostTrusted(trusted, config.publicHostname)
  const viaCloudflare = isViaCloudflare(headers, config.publicHostname, remoteAddress)
  const restartOptions = isRecord(restart) ? restart : {}
  const restartProfileDir = restartProfileDirFromOptions(restartOptions)
  const restartStatus = sanitizeRestartStatus(
    readRestartStatusFile(restartProfileDir, restartOptions.readFile),
    BOOT_ID,
  )
  const platform = typeof restartOptions.platform === 'string' ? restartOptions.platform : process.platform
  return {
    ok: true,
    config,
    tokenConfigured: token.tokenConfigured,
    tokenSource: token.tokenSource,
    hostTrusted,
    viaCloudflare,
    canSave: !viaCloudflare,
    apiTokenConfigured: apiTokenState.configured,
    apiTokenSource: apiTokenState.source,
    localOrigin: ctx.webServer.getOrigin(),
    bootId: BOOT_ID,
    canRestart: RESTART_PLATFORMS.includes(platform),
    restart: restartStatus,
  }
}

async function readJsonBody(req) {
  const contentType = req.headers['content-type'] ?? ''
  if (!/^application\/json(?:\s*;|$)/i.test(String(contentType))) {
    throw new AdminError('Content-Type 必须是 application/json', 415, 'unsupported-media-type')
  }
  const declaredLength = Number(req.headers?.['content-length'])
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new AdminError('请求体过大（上限 64 KiB）', 413, 'body-too-large')
  }
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      throw new AdminError('请求体过大（上限 64 KiB）', 413, 'body-too-large')
    }
    chunks.push(buffer)
  }
  if (size === 0) throw new AdminError('请求体为空', 400, 'invalid-json')
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new AdminError('请求体不是有效 JSON', 400, 'invalid-json')
  }
  if (!isRecord(parsed)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  return parsed
}

/**
 * Apply one settings save with preflight validation and compensating rollback.
 * @param ctx - admin plugin Context.
 * @param headers - request headers (used for the remote-save guard).
 * @param body - parsed POST body: { config, tunnelToken?, clearTunnelToken? }.
 */
const writeQueues = new WeakMap()
const pendingWrites = new WeakMap()

/** Number of settings writes queued or running for this admin instance. */
function pendingWriteCount(ctx) {
  if (ctx === null || typeof ctx !== 'object') return 0
  return pendingWrites.get(ctx) ?? 0
}

/**
 * Reject settings writes while a restart/update helper owns the single-flight
 * lock: the Host is about to exit or is installing a new package version.
 */
function assertRestartIdle() {
  if (restartLockActive(defaultRestartState, Date.now())) {
    throw new AdminError('更新或重启正在进行，配置暂时只读；请稍后重试。', 409, 'restart-in-progress')
  }
}

/**
 * Serialize every settings write (save and one-click provisioning) per admin
 * instance. Provisioning takes tens of seconds; a concurrent save must not
 * interleave with its snapshot or credential writes.
 */
function enqueueWrite(ctx, task) {
  const previous = writeQueues.get(ctx) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(task)
  writeQueues.set(ctx, current.catch(() => {}))
  if (ctx !== null && typeof ctx === 'object') {
    pendingWrites.set(ctx, (pendingWrites.get(ctx) ?? 0) + 1)
    const settle = () => {
      const next = (pendingWrites.get(ctx) ?? 0) - 1
      if (next <= 0) pendingWrites.delete(ctx)
      else pendingWrites.set(ctx, next)
    }
    current.then(settle, settle)
  }
  return current
}

export async function saveConfig(ctx, headers, body, options = {}) {
  return enqueueWrite(ctx, () => saveConfigLocked(ctx, headers, body, options))
}

async function prepareSavePlan(ctx, headers, body, { remoteAddress = '', forceCredentialRevision = false, internalPatch } = {}) {
  const { main, connection } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 easydsh 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const effective = entryConfig(main)
  const current = projectConfig(effective)
  if (isViaCloudflare(headers, current.publicHostname, remoteAddress)) {
    throw new AdminError('正在经 Cloudflare 公网访问：保存会重启隧道并断开当前连接，此处只读。请在本机 DSH 页面（localOrigin）的 Plugins 配置页修改并保存。', 403, 'remote-save-disabled')
  }
  if (!isRecord(body)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  const patch = sanitizeUiConfig(body.config)
  if (body.tunnelToken !== undefined && typeof body.tunnelToken !== 'string') throw new AdminError('tunnelToken 必须是字符串', 400, 'invalid-config')
  const tunnelToken = typeof body.tunnelToken === 'string' ? body.tunnelToken.trim() : ''
  if (typeof body.tunnelToken === 'string' && body.tunnelToken !== '' && tunnelToken === '') throw new AdminError('tunnelToken 不能只包含空白', 400, 'invalid-config')
  if (tunnelToken.length > MAX_TOKEN_LENGTH) throw new AdminError('tunnelToken 过长', 400, 'invalid-config')
  if (tunnelToken !== '' && /\s/.test(tunnelToken)) throw new AdminError('tunnelToken 不能包含空白字符', 400, 'invalid-config')
  const clearTunnelToken = body.clearTunnelToken === true
  if (clearTunnelToken && tunnelToken !== '') throw new AdminError('不能同时设置和清除 Tunnel Token', 400, 'invalid-config')
  const tokenAction = tunnelToken !== '' ? 'set' : clearTunnelToken ? 'clear' : 'none'

  const apiTokenInput = readApiTokenInput(body)
  const clearApiToken = body.clearApiToken === true
  if (clearApiToken && apiTokenInput !== '') {
    throw new AdminError('不能同时设置和清除 Cloudflare API Token', 400, 'invalid-config')
  }
  if (clearApiToken) {
    const apiState = await getApiTokenState(ctx.credentials, { strict: true })
    if (!apiState.stored) {
      throw new AdminError('只有保存在 DSH Credentials 中的 Cloudflare API Token 才能在这里清除；当前来源无法在界面清除。', 400, 'api-token-not-stored')
    }
  }
  const apiTokenRollback = apiTokenInput !== '' || clearApiToken
    ? await snapshotStoredApiToken(ctx)
    : undefined

  let tokenState
  try {
    tokenState = await getTokenState(ctx.credentials)
  } catch (error) {
    if (error instanceof AdminError) throw error
    throw new AdminError(`读取 DSH Credentials 失败：${errorMessage(error)}`, 500, 'credentials-error')
  }
  if (tokenAction === 'clear' && tokenState.tokenSource !== 'stored') {
    throw new AdminError('只有保存在 DSH Credentials 中的 Tunnel Token 才能在这里清除；当前来源无法在界面清除。', 400, 'token-not-stored')
  }

  let normalized
  try {
    normalized = normalizeConfig({
      ...current,
      ...patch,
    })
  } catch (error) {
    throw new AdminError(errorMessage(error), 400, 'invalid-config')
  }
  if (normalized !== undefined) {
    // Store the canonical forms so the trusted-host check and the next page
    // load see exactly the hostname/issuer that verification will use.
    patch.publicHostname = normalized.publicHostname
    patch.teamDomain = normalized.issuer
  }
  if (normalized !== undefined) {
    const available = tokenAction === 'set' ? true : tokenAction === 'clear' ? false : tokenState.tokenConfigured
    if (!available) {
      const message = tokenAction === 'clear'
        ? '当前已启用远程访问，不能清除 Tunnel Token。请先点击「停用」关闭远程访问，再清除已保存的 Tunnel Token；清除不会修改其它配置。'
        : 'Tunnel Token 不可用：请在设置页填写并保存 Tunnel Token。'
      throw new AdminError(message, 400, 'token-missing')
    }
  }

  let oldStoredToken
  if (tokenAction !== 'none' && tokenState.tokenSource === 'stored') {
    try {
      const hit = await ctx.credentials.resolve(TUNNEL_TOKEN_REF)
      oldStoredToken = typeof hit?.value === 'string' ? hit.value : undefined
    } catch {
      oldStoredToken = undefined
    }
    if (oldStoredToken === undefined) throw new AdminError('无法读取已保存的 Tunnel Token，不能安全修改', 500, 'credentials-error')
  }

  const managedTrustedHostsBefore = managedTrustedHostsOf(main)
  const nextHostname = patch.enabled === true ? patch.publicHostname : canonicalHostnameOrEmpty(patch.publicHostname)
  // Owned hosts are released only when remote access is disabled or the
  // configured hostname changed; external entries are never guessed.
  const releaseCandidates = managedTrustedHostsBefore.filter((host) => !(patch.enabled === true && host === nextHostname))
  const wantRemoveOwned = releaseCandidates.length > 0
  const trustedBefore = effectiveTrustedHosts(connection)
  const needTrust = patch.enabled && patch.publicHostname !== ''
    && !isPublicHostTrusted(trustedBefore, patch.publicHostname)
  const needTrustUpdate = needTrust || wantRemoveOwned
  if (needTrustUpdate) {
    if (connection === undefined) {
      throw new AdminError('找不到 connection 配置行，无法更新 trustedHosts 归属项。请确认 @deepseek-ai/dsh-client-connection 已加载。', 409, 'connection-missing')
    }
    if (!Array.isArray(trustedBefore)) {
      throw new AdminError('无法读取 connection 的 trustedHosts（connection 行未激活或格式未知），不能更新公网主机名信任项。', 409, 'trusted-hosts-unavailable')
    }
  }
  const connectionRaw = needTrustUpdate ? rawConfig(connection) : undefined
  const oldTrustedHostsPresent = connectionRaw !== undefined && Object.hasOwn(connectionRaw, 'trustedHosts')
  const oldTrustedHostsRaw = oldTrustedHostsPresent ? structuredClone(connectionRaw.trustedHosts) : undefined
  const rawTrustedIsArray = oldTrustedHostsPresent && Array.isArray(oldTrustedHostsRaw)
  // When adding to an expression converts it to an array, owned entries in the
  // materialized effective list can safely be released in the same edit.
  const removeHosts = rawTrustedIsArray
    ? releaseCandidates.filter((host) => oldTrustedHostsRaw.some((entry) => trustedHostEntryKey(entry) === host))
    : (needTrust ? releaseCandidates : [])
  const expressionPreserved = wantRemoveOwned && !rawTrustedIsArray && !needTrust
  const mainConfigBefore = main.fiber?.config
  return {
    main,
    connection,
    patch,
    tokenAction,
    tunnelToken,
    oldStoredToken,
    trustedBefore,
    needTrust,
    needTrustUpdate,
    oldTrustedHostsPresent,
    oldTrustedHostsRaw,
    removeHosts,
    releaseCandidates,
    expressionPreserved,
    managedTrustedHostsBefore,
    clearApiToken,
    apiToken: apiTokenInput,
    apiTokenRollback,
    mainConfigBefore,
    forceCredentialRevision,
    internalPatch: sanitizeInternalPatch(internalPatch),
  }
}

async function executeSavePlan(ctx, plan, { beforeRollbackReload } = {}) {
  const {
    main,
    connection,
    patch,
    tokenAction,
    tunnelToken,
    oldStoredToken,
    trustedBefore,
    needTrust,
    oldTrustedHostsPresent,
    needTrustUpdate,
    removeHosts,
    releaseCandidates,
    expressionPreserved,
    managedTrustedHostsBefore,
    internalPatch,
    oldTrustedHostsRaw,
    mainConfigBefore,
    forceCredentialRevision,
    apiToken,
    clearApiToken,
    apiTokenRollback,
  } = plan
  let credentialChanged = false
  let connectionChanged = false
  let apiTokenChanged = false
  let tunnelTokenChanged = false
  let addedHosts = []
  let removedHosts = []
  let managedHostsAfter = managedTrustedHostsBefore
  let trustedHostsCleanup
  try {
    if (tokenAction === 'set') {
      try {
        await ctx.credentials.set(TUNNEL_TOKEN_REF, tunnelToken)
      } catch (error) {
        throw new AdminError(`保存 Tunnel Token 到 DSH Credentials 失败：${errorMessage(error)}`, 500, 'credentials-error')
      }
      credentialChanged = true
      tunnelTokenChanged = true
    } else if (tokenAction === 'clear') {
      try {
        await ctx.credentials.unset(TUNNEL_TOKEN_REF)
      } catch (error) {
        throw new AdminError(`从 DSH Credentials 清除 Tunnel Token 失败：${errorMessage(error)}`, 500, 'credentials-error')
      }
      credentialChanged = true
      tunnelTokenChanged = true
    }
    if (clearApiToken || apiToken !== '') {
      try {
        if (clearApiToken) await ctx.credentials.unset(CLOUDFLARE_API_TOKEN_REF)
        else await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken)
      } catch (error) {
        throw new AdminError(
          `保存 Cloudflare API Token 到 DSH Credentials 失败：${errorMessage(error)}`,
          500,
          'api-token-save-failed',
        )
      }
      apiTokenChanged = true
      credentialChanged = true
    }
    if (needTrustUpdate && (needTrust || removeHosts.length > 0)) {
      let changed = false
      await ctx.configEditor.edit(connection, (currentConnection) => {
        const currentValue = currentConnection?.trustedHosts
        const base = Array.isArray(currentValue)
          ? [...currentValue]
          : (Array.isArray(trustedBefore) ? [...trustedBefore] : [])
        const kept = []
        const removals = []
        base.forEach((entry, index) => {
          const key = trustedHostEntryKey(entry)
          if (key !== '' && removeHosts.includes(key)) removals.push({ index, entry })
          else kept.push(entry)
        })
        const next = [...kept]
        const additions = []
        if (needTrust && patch.publicHostname !== '' && !next.some((entry) => trustedHostEntryKey(entry) === patch.publicHostname)) {
          next.push(patch.publicHostname)
          additions.push(patch.publicHostname)
        }
        addedHosts = additions
        removedHosts = removals
        if (additions.length === 0 && removals.length === 0) return currentConnection
        changed = true
        return {
          ...currentConnection,
          trustedHosts: next,
        }
      })
      connectionChanged = changed
    }
    if (expressionPreserved) {
      managedHostsAfter = managedTrustedHostsBefore
      trustedHostsCleanup = 'expression-preserved'
    } else {
      const nextOwned = managedTrustedHostsBefore.filter((host) => !releaseCandidates.includes(host))
      for (const host of addedHosts) {
        if (!nextOwned.includes(host)) nextOwned.push(host)
      }
      managedHostsAfter = nextOwned
    }
    const finalPatch = { ...patch, ...internalPatch }
    if (managedHostsAfter.length !== managedTrustedHostsBefore.length
      || managedHostsAfter.some((host, index) => host !== managedTrustedHostsBefore[index])) {
      finalPatch.managedTrustedHosts = managedHostsAfter
    }
    if (tokenAction !== 'none' || apiTokenChanged || forceCredentialRevision) finalPatch.credentialRevision = randomUUID()
    await ctx.configEditor.editRow(main, (currentMain) => ({ ...currentMain, ...finalPatch }))
  } catch (error) {
    const rollbackErrors = []
    if (connectionChanged) {
      try {
        const originalWasStaticArray = oldTrustedHostsPresent && Array.isArray(oldTrustedHostsRaw)
        await ctx.configEditor.edit(connection, (currentConnection) => {
          const next = { ...currentConnection }
          if (!originalWasStaticArray) {
            if (!oldTrustedHostsPresent) delete next.trustedHosts
            else next.trustedHosts = structuredClone(oldTrustedHostsRaw)
            return next
          }
          const currentValue = currentConnection?.trustedHosts
          if (!Array.isArray(currentValue)) {
            next.trustedHosts = structuredClone(oldTrustedHostsRaw)
            return next
          }
          const list = [...currentValue]
          for (const added of addedHosts) {
            const index = list.lastIndexOf(added)
            if (index !== -1) list.splice(index, 1)
          }
          const restored = [...removedHosts].sort((left, right) => left.index - right.index)
          for (const item of restored) {
            const index = Math.min(Math.max(item.index, 0), list.length)
            list.splice(index, 0, item.entry)
          }
          next.trustedHosts = list
          return next
        })
      } catch (rollbackError) {
        rollbackErrors.push(`connection.trustedHosts: ${errorMessage(rollbackError)}`)
      }
    }
    if (credentialChanged) {
      if (apiTokenChanged) {
        try {
          if (apiTokenRollback?.stored) await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiTokenRollback.value)
          else await ctx.credentials.unset(CLOUDFLARE_API_TOKEN_REF)
        } catch (rollbackError) {
          rollbackErrors.push(`api-credentials: ${errorMessage(rollbackError)}`)
        }
      }
      if (tunnelTokenChanged) {
        try {
          if (oldStoredToken !== undefined) await ctx.credentials.set(TUNNEL_TOKEN_REF, oldStoredToken)
          else await ctx.credentials.unset(TUNNEL_TOKEN_REF)
        } catch (rollbackError) {
          rollbackErrors.push(`credentials: ${errorMessage(rollbackError)}`)
        }
      }
    }
    let beforeRollbackReloadFailed = false
    if (typeof beforeRollbackReload === 'function') {
      try {
        await beforeRollbackReload()
      } catch (hookError) {
        beforeRollbackReloadFailed = true
        rollbackErrors.push(`credentials: ${errorMessage(hookError)}`)
      }
    }
    if (credentialChanged && !beforeRollbackReloadFailed) {
      // DSH's rejected editRow reconciles the prior patches again. If that
      // rollback (or a connection rollback) restarted the active main plugin,
      // it may hold the new token; reload once after restoring credentials. A
      // schema-rejected edit never touched the fiber's raw config, so it does
      // not need a second activation attempt (which could mask a clean 400
      // with a redundant reload failure).
      const currentMain = findEntries(ctx).main
      const mayHoldNewToken = connectionChanged
        || (currentMain !== undefined && currentMain.fiber?.config !== mainConfigBefore)
      if (mayHoldNewToken && currentMain?.fiber?.state === FIBER_STATE_ACTIVE) {
        try {
          await ctx.configEditor.editRow(currentMain, (config) => ({ ...config, credentialRevision: randomUUID() }))
        } catch (rollbackError) {
          rollbackErrors.push(`reload: ${errorMessage(rollbackError)}`)
        }
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AdminError(
        `保存失败，且补偿未完全成功：${errorMessage(error)}；${rollbackErrors.join('；')}`,
        500,
        'partial-save',
        { partial: true, partialDetails: rollbackErrors },
      )
    }
    if (error instanceof AdminError) throw error
    const systemError = typeof error?.code === 'string' && /^(?:E[A-Z0-9]+|ERR_[A-Z0-9_]+)$/.test(error.code)
    throw new AdminError(errorMessage(error), systemError ? 500 : 400, 'save-failed')
  }
  return trustedHostsCleanup === undefined ? {} : { trustedHostsCleanup }
}

async function describeStateAfterWrite(ctx, headers, remoteAddress = '') {
  try {
    return await describeState(ctx, headers, remoteAddress, { strictApiToken: true })
  } catch (error) {
    throw new AdminError(
      '远程访问配置已保存，但读取最新状态失败。请刷新页面确认已保存状态。',
      500,
      'state-read-failed',
      { partial: true, partialDetails: [`state: ${errorMessage(error)}`] },
    )
  }
}

async function saveConfigLocked(ctx, headers, body, { readState = true, remoteAddress = '', forceCredentialRevision = false, internalPatch } = {}) {
  assertRestartIdle()
  const plan = await prepareSavePlan(ctx, headers, body, { remoteAddress, forceCredentialRevision, internalPatch })
  return persistSavePlan(ctx, headers, plan, { readState, remoteAddress })
}

async function persistSavePlan(ctx, headers, plan, { readState = true, remoteAddress = '', beforeRollbackReload } = {}) {
  const outcome = await executeSavePlan(ctx, plan, { beforeRollbackReload })
  const extra = outcome?.trustedHostsCleanup === undefined ? {} : { trustedHostsCleanup: outcome.trustedHostsCleanup }
  if (!readState) return extra
  const state = await describeStateAfterWrite(ctx, headers, remoteAddress)
  return { ...state, ...extra }
}

function readApiTokenInput(body) {
  if (body.apiToken === undefined) return ''
  if (typeof body.apiToken !== 'string') throw new AdminError('apiToken 必须是字符串', 400, 'invalid-config')
  const value = body.apiToken.trim()
  if (body.apiToken !== '' && value === '') throw new AdminError('apiToken 不能只包含空白', 400, 'invalid-config')
  if (value === '') return ''
  return normalizeApiTokenForAdmin(value)
}

function normalizeApiTokenForAdmin(raw, { source = 'input' } = {}) {
  if (typeof raw === 'string' && raw.trim().length > MAX_API_TOKEN_LENGTH) {
    throw new AdminError(
      source === 'stored'
        ? '已保存的 Cloudflare API Token 无效（长度超过限制），请重新填写 Cloudflare API Token 覆盖保存。'
        : 'apiToken 过长',
      400,
      source === 'stored' ? 'invalid-token-format' : 'invalid-config',
    )
  }
  try {
    return normalizeCloudflareApiToken(raw)
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      if (source === 'stored') {
        throw new AdminError(
          `已保存的 Cloudflare API Token 无效，请重新填写 Cloudflare API Token 覆盖保存：${error.message}`,
          400,
          error.code,
        )
      }
      throw new AdminError(error.message, 400, error.code)
    }
    throw error
  }
}

async function resolveCloudflareApiToken(ctx, input) {
  const provided = typeof input === 'string' ? input.trim() : ''
  if (provided !== '') return normalizeApiTokenForAdmin(provided)
  try {
    const hit = await ctx.credentials.resolve(CLOUDFLARE_API_TOKEN_REF)
    const stored = typeof hit?.value === 'string' ? hit.value.trim() : ''
    if (stored !== '') return normalizeApiTokenForAdmin(stored, { source: 'stored' })
  } catch (error) {
    if (error instanceof AdminError) throw error
    throw new AdminError(`读取 DSH Credentials 中的 Cloudflare API Token 失败：${errorMessage(error)}`, 500, 'credentials-error')
  }
  throw new AdminError('请填写 Cloudflare API Token。', 400, 'api-token-missing')
}

/**
 * One-click setup: use a Cloudflare API token to find-or-create the Access
 * application/policy, tunnel, ingress rule and DNS record, then save the
 * resulting plugin config through the normal validated save path.
 * @param ctx - admin plugin Context.
 * @param headers - request headers (remote-save guard).
 * @param body - { config, apiToken? }.
 */
/**
 * Serialize provisioning per admin instance so two tabs cannot race the
 * find-or-create Cloudflare calls for the same hostname.
 */
export async function provisionFromUi(ctx, headers, body, options = {}) {
  return enqueueWrite(ctx, () => provisionFromUiLocked(ctx, headers, body, options))
}

async function provisionFromUiLocked(ctx, headers, body, options = {}) {
  assertRestartIdle()
  const { main } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 easydsh 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const current = projectConfig(entryConfig(main))
  const remoteAddress = typeof options.remoteAddress === 'string' ? options.remoteAddress : ''
  if (isViaCloudflare(headers, current.publicHostname, remoteAddress)) {
    throw new AdminError('正在经 Cloudflare 公网访问：保存会重启隧道并断开当前连接，此处只读。请在本机 DSH 页面（localOrigin）的 Plugins 配置页修改并保存。', 403, 'remote-save-disabled')
  }
  const signal = options.signal
  const abortProvision = () => new AdminError('一键配置已取消（客户端断开连接），未修改本地配置与凭据。', 503, 'provision-aborted')
  const ensureNotAborted = () => {
    if (signal?.aborted === true) throw abortProvision()
  }
  if (!isRecord(body)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  const patch = sanitizeUiConfig(body.config)
  ensureNotAborted()
  const apiTokenInput = readApiTokenInput(body)
  const apiToken = await resolveCloudflareApiToken(ctx, apiTokenInput)
  ensureNotAborted()
  let hostname = patch.publicHostname.trim()
  if (hostname === '') {
    try {
      const zones = await createCloudflareClient({ token: apiToken, ...options }).listZones()
      if (zones.length === 1) {
        hostname = `dsh.${zones[0].name.toLowerCase()}`
      } else if (zones.length === 0) {
        throw new CloudflareApiError(
          '没有找到可用的 Cloudflare Zone。请确认 Token 具有 Zone Read 权限，且资源范围包含目标域名。',
          { code: 'zone-not-found' },
        )
      } else {
        throw new CloudflareApiError(
          `检测到多个 Cloudflare Zone（${zones.map((zone) => zone.name).join('、')}）。请在「公网主机名」里填一个，例如 dsh.${zones[0].name}。`,
          { code: 'zone-ambiguous' },
        )
      }
    } catch (error) {
      if (error instanceof CloudflareApiError) {
        if (error.code === 'aborted') throw abortProvision()
        throw new AdminError(error.message, 502, error.code)
      }
      throw error
    }
  }
  try {
    hostname = normalizePublicHostname(hostname)
  } catch (error) {
    throw new AdminError(errorMessage(error), 400, 'invalid-config')
  }
  ensureNotAborted()
  try {
    // Validate the form, trustedHosts availability and the save preconditions
    // before any Cloudflare resource is created. The real values arrive after
    // provisioning and go through saveConfig again.
    await prepareSavePlan(ctx, headers, {
      config: {
        ...patch,
        enabled: true,
        publicHostname: hostname,
        teamDomain: 'https://preflight.cloudflareaccess.com',
        audience: 'preflight',
      },
      tunnelToken: 'preflight-token',
    }, { remoteAddress })
  } catch (error) {
    if (error instanceof AdminError) throw error
    throw new AdminError(errorMessage(error), 400, 'invalid-config')
  }
  ensureNotAborted()
  const apiTokenRollback = apiTokenInput !== '' ? await snapshotStoredApiToken(ctx) : undefined
  const recordedAccessAppId = managedAccessAppIdOf(main)
  let provisioned
  try {
    provisioned = await provisionCloudflare({
      token: apiToken,
      hostname,
      service: ctx.webServer.getOrigin(),
      identities: patch.allowedIdentities,
      managedAccessAppId: recordedAccessAppId,
      ...options,
    })
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      if (error.code === 'aborted') throw abortProvision()
      let statusCode = 502
      if (error.code === 'unsupported-identity') statusCode = 400
      else if (error.code === 'access-policy-mismatch') statusCode = 409
      throw new AdminError(error.message, statusCode, error.code)
    }
    throw error
  }
  ensureNotAborted()
  const nextConfig = {
    ...patch,
    enabled: true,
    publicHostname: hostname,
    teamDomain: provisioned.teamDomain,
    audience: provisioned.audience,
  }
  const savePlan = await prepareSavePlan(ctx, headers, {
    config: nextConfig,
    tunnelToken: provisioned.tunnelToken,
  }, {
    remoteAddress,
    internalPatch: {
      managedAccessAppId: provisioned.accessAppManaged === true && typeof provisioned.accessAppId === 'string' ? provisioned.accessAppId : '',
    },
  })
  ensureNotAborted()
  // Persist a pasted API token before the main config save triggers a plugin
  // reload, so the reloaded plugin can sync Tunnel ingress with it. A token
  // resolved from the environment or DSH Credentials is never copied to disk.
  // null means no write was attempted; true/false reflects the write result.
  let apiTokenSaved = null
  let apiTokenRestoreAttempted = false
  let apiTokenRestored = false
  // Idempotent at attempt level: once the save-rollback hook has tried to
  // restore the pasted token (success or failure), the outer catch must not
  // retry it or append a duplicate `credentials:` detail.
  const restoreApiToken = async () => {
    if (apiTokenSaved !== true || apiTokenRestoreAttempted || apiTokenRestored) return
    apiTokenRestoreAttempted = true
    if (apiTokenRollback.stored) await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiTokenRollback.value)
    else await ctx.credentials.unset(CLOUDFLARE_API_TOKEN_REF)
    apiTokenRestored = true
  }
  if (apiTokenInput !== '') {
    apiTokenSaved = false
    try {
      await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken)
      apiTokenSaved = true
    } catch (error) {
      ctx.logger?.warn?.('easydsh: 保存 Cloudflare API Token 失败', error)
    }
  }
  let saved
  try {
    saved = await persistSavePlan(ctx, headers, savePlan, {
      readState: false,
      remoteAddress,
      beforeRollbackReload: restoreApiToken,
    })
  } catch (error) {
    if (apiTokenSaved === true && !apiTokenRestored && !apiTokenRestoreAttempted) {
      try {
        await restoreApiToken()
      } catch (rollbackError) {
        const details = [
          ...(error instanceof AdminError && Array.isArray(error.partialDetails) ? error.partialDetails : [errorMessage(error)]),
          `credentials: ${errorMessage(rollbackError)}`,
        ]
        throw new AdminError(
          `保存失败，且 Cloudflare API Token 未能恢复：${errorMessage(error)}；${errorMessage(rollbackError)}`,
          500,
          'partial-save',
          { partial: true, partialDetails: details },
        )
      }
    }
    throw error
  }
  const state = await describeStateAfterWrite(ctx, headers, remoteAddress)
  return {
    ...state,
    ...(saved?.trustedHostsCleanup !== undefined ? { trustedHostsCleanup: saved.trustedHostsCleanup } : {}),
    provision: {
      accessAppCreated: provisioned.accessAppCreated,
      accessAppReused: provisioned.accessAppReused,
      accessAppManaged: provisioned.accessAppManaged === true,
      accessPoliciesUnchanged: provisioned.accessPoliciesUnchanged === true,
      accessPoliciesUpdated: provisioned.accessPoliciesUpdated === true,
      tunnelCreated: provisioned.tunnelCreated,
      dnsRecordCreated: provisioned.dnsRecordCreated,
      dnsRecordUpdated: provisioned.dnsRecordUpdated,
      ownerEmail: provisioned.ownerEmail,
      apiTokenSaved,
    },
  }
}

/**
 * Disable remote access and optionally remove this hostname's Cloudflare
 * resources first. By default cloud resources are kept and only local stored
 * credentials are cleared.
 * @param ctx - admin plugin Context.
 * @param headers - request headers (remote-save guard).
 * @param body - { deleteCloudflareResources?, hostname?, apiToken? }.
 */
export async function cleanupFromUi(ctx, headers, body, options = {}) {
  return enqueueWrite(ctx, () => cleanupFromUiLocked(ctx, headers, body, options))
}

function validateDestructiveCleanupHostname(body, current) {
  if (typeof body.hostname !== 'string' || body.hostname.trim() === '') {
    throw new AdminError('hostname 必填，且必须是当前已保存的公网主机名。', 400, 'invalid-hostname')
  }
  let requested
  try {
    requested = normalizePublicHostname(body.hostname)
  } catch (error) {
    throw new AdminError(`hostname 无效：${errorMessage(error)}`, 400, 'invalid-hostname')
  }
  let saved
  try {
    saved = normalizePublicHostname(current.publicHostname)
  } catch {
    throw new AdminError('当前已保存的 publicHostname 缺失或无效，无法确认清理目标，请刷新设置页后重试。', 409, 'hostname-mismatch')
  }
  if (requested !== saved) {
    throw new AdminError('请求的 hostname 与当前已保存的 publicHostname 不一致，请刷新设置页后重试。', 409, 'hostname-mismatch')
  }
  return requested
}

async function cleanupFromUiLocked(ctx, headers, body, options = {}) {
  assertRestartIdle()
  const { main } = findEntries(ctx)
  if (main === undefined) throw new AdminError('找不到 easydsh 配置行（插件未安装或未正确加载）', 404, 'missing-entry')
  const current = projectConfig(entryConfig(main))
  const remoteAddress = typeof options.remoteAddress === 'string' ? options.remoteAddress : ''
  if (isViaCloudflare(headers, current.publicHostname, remoteAddress)) {
    throw new AdminError('正在经 Cloudflare 公网访问：保存会重启隧道并断开当前连接，此处只读。请在本机 DSH 页面（localOrigin）的 Plugins 配置页修改并保存。', 403, 'remote-save-disabled')
  }
  if (!isRecord(body)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  if (body.deleteCloudflareResources !== undefined && typeof body.deleteCloudflareResources !== 'boolean') {
    throw new AdminError('deleteCloudflareResources 必须是布尔值', 400, 'invalid-config')
  }
  const deleteCloudflareResources = body.deleteCloudflareResources === true
  const signal = options.signal
  const abortCleanup = () => new AdminError('清理已取消（客户端断开连接），未修改本地配置与凭据。', 503, 'cleanup-aborted')
  const ensureCleanupNotAborted = () => {
    if (signal?.aborted === true) throw abortCleanup()
  }
  ensureCleanupNotAborted()
  const recordedAccessAppId = managedAccessAppIdOf(main)

  let hostname
  let apiToken
  if (deleteCloudflareResources) {
    if (body.apiToken !== undefined && typeof body.apiToken !== 'string') {
      throw new AdminError('apiToken 必须是字符串', 400, 'invalid-config')
    }
    hostname = validateDestructiveCleanupHostname(body, current)
    apiToken = await resolveCloudflareApiToken(ctx, body.apiToken)
  }
  const tokenState = await getTokenState(ctx.credentials)
  const apiTokenState = await getApiTokenState(ctx.credentials, { strict: true })

  // Preflight local disable & credential clear plan before deleting any cloud
  // resources so local credential/config validation failures abort cleanly.
  const preflightBody = { config: { ...current, enabled: false } }
  if (tokenState.tokenSource === 'stored') preflightBody.clearTunnelToken = true
  if (apiTokenState.stored) preflightBody.clearApiToken = true
  await prepareSavePlan(ctx, headers, preflightBody, {
    remoteAddress,
    forceCredentialRevision: true,
  })
  ensureCleanupNotAborted()

  let cleanupResult
  if (deleteCloudflareResources) {
    try {
      cleanupResult = await cleanupCloudflare({
        token: apiToken,
        hostname,
        managedAccessAppId: recordedAccessAppId,
        ...options,
      })
    } catch (error) {
      if (error instanceof CloudflareApiError) {
        if (error.code === 'aborted') throw new AdminError(error.message, 503, 'cleanup-aborted')
      }
      throw error
    }
  }

  // Only a real cloud write (attempted PUT/DELETE, tracked by
  // `cloudMutationStarted`) makes cleanup best-effort: disable locally, keep
  // the saved API Token for retry and return 200 with `errors`. Read-only probe
  // errors attempt zero cloud writes, so a client disconnect that reaches the
  // local save still maps to 503 `cleanup-aborted` without local changes.
  const cloudCleanupFailed = deleteCloudflareResources
    && cleanupResult !== undefined
    && cleanupResult.errors.length > 0
  const cloudMutationStarted = cleanupResult?.cloudMutationStarted === true
  const cloudResourcesModified = cleanupResult !== undefined
    && (cleanupResult.accessAppDeleted === true
      || cleanupResult.dnsRecordsDeleted > 0
      || cleanupResult.ingressRemoved === true)
  if (!cloudMutationStarted) ensureCleanupNotAborted()
  // Internal bookkeeping only: never expose it in the API `cleanup` payload.
  const cleanupPayload = { ...(cleanupResult ?? {}) }
  delete cleanupPayload.cloudMutationStarted
  const saveBody = { config: { ...current, enabled: false } }
  if (tokenState.tokenSource === 'stored') saveBody.clearTunnelToken = true
  if (apiTokenState.stored && !cloudCleanupFailed) saveBody.clearApiToken = true
  const internalPatch = cleanupResult?.accessAppDeleted === true ? { managedAccessAppId: '' } : {}
  let saved
  try {
    saved = await saveConfigLocked(ctx, headers, saveBody, {
      readState: false,
      remoteAddress,
      forceCredentialRevision: true,
      internalPatch,
    })
  } catch (error) {
    if (cloudMutationStarted || cloudResourcesModified || cloudCleanupFailed) {
      const details = [
        ...(error instanceof AdminError && Array.isArray(error.partialDetails) ? error.partialDetails : [errorMessage(error)]),
        cloudResourcesModified
          ? 'cloudflare: 云端资源已部分或全部删除，但本地配置未能保存为停用状态'
          : 'cloudflare: 云端清理请求出现错误（未确认删除任何云端资源），本地配置未能保存为停用状态',
      ]
      throw new AdminError(
        cloudResourcesModified
          ? `Cloudflare 云端资源已删除，但本地停用保存失败：${errorMessage(error)}`
          : `Cloudflare 云端清理出现错误（未确认删除任何云端资源），且本地停用保存失败：${errorMessage(error)}`,
        500,
        'partial-cleanup',
        { partial: true, partialDetails: details },
      )
    }
    throw error
  }
  const state = await describeStateAfterWrite(ctx, headers, remoteAddress)
  return {
    ...state,
    ...(saved?.trustedHostsCleanup !== undefined ? { trustedHostsCleanup: saved.trustedHostsCleanup } : {}),
    cleanup: {
      cloudResourcesDeleted: deleteCloudflareResources
        && cleanupResult !== undefined
        && cleanupResult.errors.length === 0
        && !cleanupResult.accessAppSkipped,
      ...cleanupPayload,
    },
  }
}

function sendJson(res, statusCode, payload, extraHeaders) {
  if (res.headersSent || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...(extraHeaders ?? {}),
  })
  res.end(body)
}

function createRequestAbort(req, res) {
  const controller = new AbortController()
  const onClose = () => {
    if (res?.writableFinished === true) return
    if (!controller.signal.aborted) controller.abort(new Error('客户端已断开连接'))
  }
  const canListen = typeof res?.on === 'function'
  if (canListen) res.on('close', onClose)
  const cleanup = () => {
    if (!canListen) return
    if (typeof res.off === 'function') res.off('close', onClose)
    else if (typeof res.removeListener === 'function') res.removeListener('close', onClose)
  }
  if (req?.aborted === true || req?.destroyed === true || req?.socket?.destroyed === true || res?.destroyed === true) {
    onClose()
  }
  return { controller, cleanup }
}


/**
 * Electron main-process PID handed to the restart helper so Windows and Linux
 * can target this DSH instance directly; injectable through `options.appPid`.
 */
function restartAppPidFromOptions(options) {
  const opts = isRecord(options) ? options : {}
  if (typeof opts.appPid === 'number' && Number.isFinite(opts.appPid)) return String(opts.appPid)
  if (typeof opts.appPid === 'string' && opts.appPid !== '') return opts.appPid
  return String(process.ppid)
}

/**
 * Accept a global-maintenance restart request and start the detached helper.
 * Responds 202 immediately: the helper performs the optional single
 * `pnpm update <names...>` and the restart, reporting its phase through
 * `easydsh-restart-status.json` (read back by the maintenance/config APIs for
 * the current boot only) and its outcome through the boot-independent
 * `easydsh-restart-last.json` (read back by the maintenance API). Allowed for
 * local and Cloudflare-remote owners alike, on macOS, Windows and Linux.
 *
 * Body forms:
 * - `{ mode: 'restart' }`: only restart DSH.
 * - `{ mode: 'update-and-restart', name }`: update one installed owned plugin.
 * - `{ mode: 'update-and-restart', all: true }`: update every owned plugin.
 */
export async function restartFromUi(ctx, body, options = {}) {
  const opts = isRecord(options) ? options : {}
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform
  if (!isRecord(body)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  const mode = body.mode
  if (!RESTART_MODES.includes(mode)) throw new AdminError('mode 必须是 restart 或 update-and-restart', 400, 'invalid-mode')
  const updating = mode === 'update-and-restart'
  let requestedName = null
  let wantAll = false
  if (updating) {
    const hasName = body.name !== undefined
    const hasAll = body.all !== undefined
    if (hasName === hasAll) {
      throw new AdminError('更新并重启需要且只能指定 name（单个插件）或 all: true（全部插件）', 400, 'invalid-package')
    }
    if (hasAll) {
      if (body.all !== true) throw new AdminError('all 必须是 true', 400, 'invalid-package')
      wantAll = true
    } else {
      if (typeof body.name !== 'string' || !isPackageName(body.name)) {
        throw new AdminError('name 必须是有效的插件名', 400, 'invalid-package')
      }
      requestedName = body.name
    }
  }
  if (!RESTART_PLATFORMS.includes(platform)) {
    throw new AdminError('一键更新与重启目前可在 macOS、Windows 与 Linux 上使用；请改用命令行或手动重启 DSH。', 501, 'unsupported-platform')
  }
  if (platform !== 'darwin') {
    // A Windows/Linux relaunch without a desktop executable would quit the
    // running DSH and then fail, so refuse before touching it.
    const appExecutable = resolveAppExecutable({ platform, env: opts.env ?? process.env, execPath: opts.execPath ?? process.execPath })
    if (appExecutable === null) {
      throw new AdminError('无法确定 DSH 桌面应用可执行文件，已保持当前状态；请手动重启 DSH。', 500, 'restart-spawn-failed')
    }
  }
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const state = isRecord(opts.state) ? opts.state : defaultRestartState
  const requestedAt = now()
  if (restartLockActive(state, requestedAt)) {
    throw new AdminError('已有更新或重启操作正在进行，请稍候再试。', 409, 'restart-in-progress')
  }
  if (pendingWriteCount(ctx) > 0) {
    throw new AdminError('配置写入正在进行，请稍候再试。', 409, 'restart-in-progress')
  }
  const token = acquireRestartLock(state, mode, requestedAt)
  const exists = typeof opts.exists === 'function' ? opts.exists : existsSync
  const moduleUrl = opts.moduleUrl ?? import.meta.url
  const env = opts.env ?? process.env
  const execPath = typeof opts.execPath === 'string' ? opts.execPath : process.execPath
  let spawned = false
  let busyTimer = null
  const stopBusyWatch = () => {
    if (busyTimer === null) return
    clearInterval(busyTimer)
    busyTimer = null
  }
  try {
    const busy = await probeDshBusy(ctx)
    if (busy === 'unknown') {
      throw new AdminError('当前无法确认 DSH 是否空闲，已保持当前状态；请稍后重试或手动重启 DSH。', 409, 'busy-unknown')
    }
    if (busy === 'busy') {
      throw new AdminError('DSH 有正在运行的任务或定时提醒，已保持当前状态；请等任务结束后重试。', 409, 'dsh-busy')
    }
    const profileDir = restartProfileDirFromOptions(opts)
    if (typeof profileDir !== 'string' || profileDir === '') {
      if (updating) {
        throw new AdminError('当前环境无法自动更新插件（找不到 DSH profile 目录）；请在终端更新后再重启，或改用「仅重启」。', 503, 'update-unavailable')
      }
      throw new AdminError('找不到 DSH profile 目录，无法启动重启助手；请手动重启 DSH。', 500, 'restart-spawn-failed')
    }
    let packageNames = []
    if (updating) {
      // Only packages whose installed version can be read take part: a half
      // installed github:chenpey dependency must never ride along in `all`.
      const owned = listOwnedPackages(profileDir).filter((pkg) => pkg.updatable === true)
      if (wantAll) {
        if (owned.length === 0) {
          throw new AdminError('当前 profile 里没有可更新的插件（未声明 github:chenpey 依赖）', 400, 'invalid-package')
        }
        packageNames = owned.map((pkg) => pkg.name)
      } else {
        if (!owned.some((pkg) => pkg.name === requestedName)) {
          throw new AdminError('name 不在当前 profile 的可更新插件列表中', 400, 'invalid-package')
        }
        packageNames = [requestedName]
      }
    }
    if (updating && resolveBundledPnpm({ env, execPath, exists }) === null) {
      throw new AdminError('当前环境无法自动更新插件（找不到随 DSH 安装的 pnpm）；请在终端更新后再重启，或改用「仅重启」。', 503, 'update-unavailable')
    }
    const helperScript = resolveHelperScript(profileDir, { moduleUrl, exists })
    if (helperScript === null) {
      throw new AdminError('找不到重启助手脚本，DSH 保持运行；请手动重启 DSH。', 500, 'restart-spawn-failed')
    }
    const startedAt = now()
    const initialPhase = updating ? 'updating' : 'restarting'
    const logPath = join(profileDir, RESTART_LOG_FILENAME)
    let logFd
    try {
      logFd = openSync(logPath, 'w', 0o600)
      // `'w'` does not tighten an existing file's mode, so set 0o600 explicitly.
      try { chmodSync(logPath, 0o600) } catch {}
    } catch {
      throw new AdminError('无法写入重启日志，DSH 保持运行；请检查 profile 目录权限。', 500, 'restart-spawn-failed')
    }
    try {
      writeRestartStatus(profileDir, buildRestartStatus({ bootId: BOOT_ID, phase: initialPhase, startedAt }))
      try {
        writeSync(logFd, `${new Date(startedAt).toISOString()} easydsh restart helper start: mode=${mode} bootId=${BOOT_ID}\n`)
      } catch {}
      // Refresh the busy marker while the lock is held: the helper re-reads it
      // right before it quits or force-ends DSH, so tasks started during a long
      // `pnpm update` are never interrupted.
      let busyPolling = false
      const refreshBusyMarker = async () => {
        if (busyPolling) return
        busyPolling = true
        try {
          const state = await probeDshBusy(ctx)
          const written = writeRestartBusyMarker(profileDir, buildRestartBusyMarker({ bootId: BOOT_ID, state, at: now() }))
          if (!written) ctx?.logger?.warn?.('easydsh: 无法写入重启忙状态标记，重启助手将按忙状态处理')
        } catch (error) {
          try { ctx?.logger?.warn?.('easydsh: 无法写入重启忙状态标记，重启助手将按忙状态处理', error) } catch {}
        } finally {
          busyPolling = false
        }
      }
      await refreshBusyMarker()
      busyTimer = setInterval(() => { void refreshBusyMarker() }, RESTART_BUSY_POLL_MS)
      if (typeof busyTimer?.unref === 'function') busyTimer.unref()
      const helperEnv = sanitizeHelperEnv(env)
      helperEnv.EASYDSH_RESTART_MODE = mode
      helperEnv.EASYDSH_RESTART_PACKAGES = packageNames.join(',')
      helperEnv.EASYDSH_RESTART_BOOT_ID = BOOT_ID
      helperEnv.EASYDSH_RESTART_PID = restartAppPidFromOptions(opts)
      const override = typeof env.DSH_DESKTOP_NODE_EXECUTABLE === 'string' ? env.DSH_DESKTOP_NODE_EXECUTABLE.trim() : ''
      const nodeExec = override !== '' ? override : execPath
      // The helper relaunches the desktop app, never a bare node/electron runtime.
      const appCandidate = [override, execPath].find((candidate) => looksLikeDesktopApp(candidate))
      if (appCandidate !== undefined) helperEnv.EASYDSH_RESTART_APP = appCandidate
      const spawn = typeof opts.spawn === 'function' ? opts.spawn : spawnProcess
      let child
      try {
        child = spawn(nodeExec, [helperScript], {
          cwd: profileDir,
          env: helperEnv,
          detached: true,
          stdio: ['ignore', logFd, logFd],
        })
        if (child === null || typeof child !== 'object') throw new Error('spawn returned no child process')
        if (typeof child.unref === 'function') child.unref()
      } catch {
        writeRestartStatus(profileDir, buildRestartStatus({
          bootId: BOOT_ID,
          phase: 'failed',
          code: 'unknown',
          startedAt,
          finishedAt: now(),
        }))
        try { writeSync(logFd, `${new Date(now()).toISOString()} easydsh restart helper failed to spawn\n`) } catch {}
        throw new AdminError('无法启动重启助手，DSH 保持运行；请查看 DSH 日志或手动重启 DSH。', 500, 'restart-spawn-failed')
      }
      spawned = true
      state.cooldownUntil = Math.max(Number(state.cooldownUntil ?? 0), now() + RESTART_COOLDOWN_MS)
      let released = false
      // A helper that dies before reporting must surface as a fixed `failed`
      // phase: the client stops polling instead of waiting out 45–135 s.
      // The helper's own specific code (`automation-denied`, `quit-timeout`, …)
      // is never overwritten.
      const markHelperFailed = () => {
        const current = sanitizeRestartStatus(readRestartStatusFile(profileDir), BOOT_ID)
        if (current !== null && current.phase === 'failed') return
        writeRestartStatus(profileDir, buildRestartStatus({
          bootId: BOOT_ID,
          phase: 'failed',
          code: 'unknown',
          startedAt,
          finishedAt: now(),
        }))
        try {
          ctx?.logger?.warn?.('easydsh: 重启助手未能完成，DSH 保持运行；请查看 easydsh-restart.log')
        } catch {}
      }
      const onExit = () => {
        if (released) return
        released = true
        stopBusyWatch()
        releaseRestartLock(state, token, now())
      }
      if (typeof child.once === 'function') child.once('exit', (code, signal) => {
        if ((code !== 0 && code !== null) || signal !== null) markHelperFailed()
        onExit()
      })
      if (typeof child.on === 'function') child.on('error', () => {
        markHelperFailed()
        onExit()
      })
      return { ok: true, status: initialPhase, mode, packages: packageNames, bootId: BOOT_ID, logFile: RESTART_LOG_FILENAME }
    } finally {
      try { closeSync(logFd) } catch {}
    }
  } catch (error) {
    stopBusyWatch()
    if (!spawned) abortRestartLock(state, token)
    throw error
  }
}

// Permanently delete one Session (and its subagent/side descendants) through
// DSH's optional workspaceRegistry service. handleApi already validated the
// method, JSON body and sessionId once; the registry call is trusted.
async function deleteSessionFromUi(ctx, body) {
  if (!isRecord(body)) throw new AdminError('请求体必须是 JSON 对象', 400, 'invalid-json')
  const sessionId = body.sessionId
  if (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId !== sessionId.trim() || sessionId.length > MAX_SESSION_ID_LENGTH) {
    throw new AdminError('sessionId 必须是非空字符串', 400, 'invalid-session-id')
  }
  const registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : ctx?.workspaceRegistry
  if (registry == null) throw new AdminError('工作区服务当前不可用，无法删除会话。', 503, 'workspace-unavailable')
  if (typeof registry.deleteSession !== 'function') throw new AdminError('当前 DSH 宿主版本不支持删除会话。', 501, 'delete-unsupported')
  let deleted
  try {
    deleted = await registry.deleteSession(sessionId)
  } catch (error) {
    const name = error?.name
    const mapped = typeof name === 'string' && Object.hasOwn(SESSION_DELETE_ERROR_MAP, name) ? SESSION_DELETE_ERROR_MAP[name] : undefined
    if (mapped !== undefined) {
      if (mapped.code === 'session-delete-failed') {
        ctx.logger?.warn?.('easydsh: 删除会话失败', error)
        const partialDetails = Array.isArray(error.remainingSessionIds)
          ? error.remainingSessionIds.filter((id) => typeof id === 'string')
          : []
        throw new AdminError(mapped.error, mapped.statusCode, mapped.code, { partial: true, partialDetails })
      }
      throw new AdminError(mapped.error, mapped.statusCode, mapped.code)
    }
    if (error?.code === 'SESSION_DELETE_UNSUPPORTED') {
      throw new AdminError('当前会话存储后端不支持删除会话。', 501, 'delete-unsupported')
    }
    ctx.logger?.warn?.('easydsh: 删除会话失败', error)
    throw new AdminError('删除会话失败，请查看 DSH 日志。', 500, 'internal')
  }
  const deletedIds = Array.isArray(deleted) ? deleted.filter((id) => typeof id === 'string' && id !== '') : []
  return { ok: true, sessionId, deletedSessionIds: deletedIds.length > 0 ? deletedIds : [sessionId] }
}


export async function handleApi(ctx, req, res, peer, options = {}) {
  const restartOptions = isRecord(options) ? options : {}
  try {
    if (!isOwnerPeer(peer)) throw new AdminError('只有 DSH owner 才能读取或修改此配置', 403, 'owner-only')
    const url = new URL(req.url ?? '/', 'http://localhost')
    const sub = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname
    if (sub !== '/config') {
      if (sub === '/maintenance') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 GET' }, { allow: 'GET' })
          return
        }
        sendJson(res, 200, describeMaintenance(restartOptions))
        return
      }
      if (sub === '/restart') {
        // Same remote policy as POST /sessions/delete: the owner may restart
        // from a phone through Cloudflare Access (isViaCloudflare is not used).
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 POST' }, { allow: 'POST' })
          return
        }
        const body = await readJsonBody(req)
        sendJson(res, 202, await restartFromUi(ctx, body, restartOptions))
        return
      }
      if (sub === '/update') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 GET' }, { allow: 'GET' })
          return
        }
        sendJson(res, 200, { ok: true, ...(await updateChecker.check()) })
        return
      }
      if (sub === '/package-updates') {
        // Background reminder for the 插件更新 list: the panel already rendered
        // from `/maintenance`, so every failure here is a silent per-package
        // answer instead of an error response.
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 GET' }, { allow: 'GET' })
          return
        }
        sendJson(res, 200, { ok: true, ...(await packageUpdatesChecker.check({ packages: ownedPackagesFromOptions(restartOptions) })) })
        return
      }
      if (sub === '/provision') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 POST' }, { allow: 'POST' })
          return
        }
        const abort = createRequestAbort(req, res)
        try {
          const body = await readJsonBody(req)
          sendJson(res, 200, await provisionFromUi(ctx, req.headers, body, {
            remoteAddress: req.socket?.remoteAddress,
            signal: abort.controller.signal,
          }))
        } finally {
          abort.cleanup()
        }
        return
      }
      if (sub === '/cleanup') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 POST' }, { allow: 'POST' })
          return
        }
        const abort = createRequestAbort(req, res)
        try {
          const body = await readJsonBody(req)
          sendJson(res, 200, await cleanupFromUi(ctx, req.headers, body, {
            remoteAddress: req.socket?.remoteAddress,
            signal: abort.controller.signal,
          }))
        } finally {
          abort.cleanup()
        }
        return
      }
      if (sub === '/sessions/delete') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 POST' }, { allow: 'POST' })
          return
        }
        const body = await readJsonBody(req)
        sendJson(res, 200, await deleteSessionFromUi(ctx, body))
        return
      }
      sendJson(res, 404, { ok: false, code: 'not-found', error: '未找到该接口' })
      return
    }
    if (req.method === 'GET') {
      sendJson(res, 200, await describeState(ctx, req.headers, req.socket?.remoteAddress, { restart: restartOptions }))
      return
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req)
      sendJson(res, 200, await saveConfig(ctx, req.headers, body, { remoteAddress: req.socket?.remoteAddress }))
      return
    }
    sendJson(res, 405, { ok: false, code: 'method-not-allowed', error: '只支持 GET 和 POST' }, { allow: 'GET, POST' })
  } catch (error) {
    if (error instanceof AdminError) {
      const payload = { ok: false, code: error.code, error: error.message }
      if (error.partial === true) {
        payload.partial = true
        payload.partialDetails = error.partialDetails
      }
      const closeConnection = error.code === 'body-too-large'
      if (closeConnection && typeof res.once === 'function') {
        if (res.writableFinished === true) req.destroy?.()
        else res.once('finish', () => req.destroy?.())
      }
      sendJson(res, error.statusCode, payload, closeConnection ? { connection: 'close' } : undefined)
      return
    }
    ctx.logger?.warn?.('easydsh: 配置接口内部错误', error)
    sendJson(res, 500, { ok: false, code: 'internal', error: '配置接口内部错误' })
  }
}

/**
 * Register the owner-only configuration API.
 * @param ctx - plugin Context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler: (req, res, peer) => handleApi(ctx, req, res, peer),
  }), 'easydsh: admin api')
}

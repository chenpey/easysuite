function subParts(pathname, prefix) {
  if (pathname === prefix) return []
  if (!pathname.startsWith(`${prefix}/`)) return null
  return pathname.slice(prefix.length + 1).split('/')
}

function clonePolicyMap(policiesByApp = {}) {
  const map = new Map()
  for (const [appId, entry] of Object.entries(policiesByApp)) {
    map.set(appId, Array.isArray(entry) ? entry.map((policy) => ({ ...policy })) : entry)
  }
  return map
}

function toResponse(out) {
  if (typeof out?.json === 'function') return out
  const status = out.status ?? 200
  const payload = Object.hasOwn(out, 'payload')
    ? out.payload
    : status >= 400
      ? { success: false, errors: out.errors ?? [{ code: status, message: out.message ?? 'boom' }] }
      : { success: true, result: out.result }
  const headers = out.headers instanceof Headers ? out.headers : new Headers(out.headers)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async json() { return payload },
    async text() { return typeof payload === 'string' ? payload : JSON.stringify(payload) },
  }
}

function lookupOverride(overrides, method, pathname) {
  const keyed = `${method} ${pathname}`
  if (Object.hasOwn(overrides, keyed)) return overrides[keyed]
  if (Object.hasOwn(overrides, pathname)) return overrides[pathname]
  return undefined
}

/**
 * Create a fake Cloudflare v4 API fetch implementation with default routes,
 * call logging, per-route overrides, and resettable mutable state.
 */
export function createCloudflareFakeApi({
  accountId = 'acct-1',
  zoneId = 'zone-1',
  zoneName = 'example.com',
  ownerEmail = 'owner@example.com',
  teamDomain = 'team.cloudflareaccess.com',
  tunnelId = 'tunnel-1',
  tunnelToken = 'tunnel-token-1',
  createdAppId = 'app-created',
  createdAppAud = 'aud-created',
  zones,
  tunnels = [],
  tunnelConfig = null,
  dnsRecords = [],
  accessApps = [],
  appsById = {},
  policiesByApp = {},
  policyExtras,
  applyAppPut = true,
  filterTunnelsByName = true,
  defaults = true,
  overrides = {},
  onRequest,
} = {}) {
  const accountPrefix = `/accounts/${accountId}`
  const zonePrefix = `/zones/${zoneId}`
  const resolvedZones = zones ?? [{ id: zoneId, name: zoneName, status: 'active', account: { id: accountId } }]

  const calls = []
  const state = {
    apps: new Map(),
    policies: new Map(),
  }

  function reset() {
    calls.length = 0
    state.apps = new Map(Object.entries(appsById).map(([id, app]) => [id, app && typeof app === 'object' ? { ...app } : app]))
    state.policies = clonePolicyMap(policiesByApp)
  }

  reset()

  function findApp(appId) {
    return state.apps.get(appId) ?? accessApps.find((app) => app?.id === appId)
  }

  function handleDefaultRoute(call) {
    const { method, pathname, query, body } = call

    if (method === 'GET' && pathname === '/user/tokens/verify') {
      return { status: 200, result: { id: 'token', status: 'active' } }
    }
    if (method === 'GET' && pathname === '/user') {
      return { result: { email: ownerEmail } }
    }
    if (method === 'GET' && pathname === '/zones') {
      const wanted = query.get('name')
      return { result: wanted === null || wanted === zoneName ? resolvedZones : [] }
    }
    if (method === 'GET' && pathname === `${accountPrefix}/access/organizations`) {
      return { result: { auth_domain: teamDomain } }
    }

    const appParts = subParts(pathname, `${accountPrefix}/access/apps`)
    if (appParts !== null) {
      if (appParts.length === 0) {
        if (method === 'GET') return { result: accessApps }
        if (method === 'POST') {
          const created = {
            id: createdAppId,
            aud: createdAppAud,
            name: body.name,
            domain: body.domain,
            type: body.type,
            ...(body.destinations === undefined ? {} : { destinations: body.destinations }),
          }
          state.apps.set(createdAppId, created)
          state.policies.set(
            createdAppId,
            (body.policies ?? []).map((policy, index) => ({ id: `policy-created-${index + 1}`, ...policy })),
          )
          return { status: 201, result: created }
        }
      } else if (appParts.length === 1) {
        const appId = decodeURIComponent(appParts[0])
        if (method === 'GET') {
          const current = findApp(appId)
          return current === undefined ? undefined : { result: current }
        }
        if (method === 'PUT') {
          const current = findApp(appId) ?? { id: appId }
          const next = { ...current, ...body }
          if (applyAppPut) state.apps.set(appId, next)
          return { result: state.apps.get(appId) ?? next }
        }
        if (method === 'DELETE') {
          return { result: { id: appId } }
        }
      } else if (appParts.length === 2 && appParts[1] === 'policies') {
        const appId = decodeURIComponent(appParts[0])
        if (method === 'GET') {
          const entry = state.policies.get(appId)
          if (entry !== undefined && !Array.isArray(entry)) return entry
          const list = entry ?? []
          return { result: policyExtras === undefined ? list : list.map((policy) => ({ ...policy, ...policyExtras })) }
        }
        if (method === 'POST') {
          const created = { id: 'policy-restored', ...body }
          state.policies.set(appId, [created])
          return { status: 201, result: created }
        }
      } else if (appParts.length === 3 && appParts[1] === 'policies') {
        const appId = decodeURIComponent(appParts[0])
        const policyId = decodeURIComponent(appParts[2])
        if (method === 'PUT') {
          const list = state.policies.get(appId) ?? []
          const next = list.map((policy) => (policy?.id === policyId ? { ...policy, ...body } : policy))
          state.policies.set(appId, next)
          return { result: next[0] ?? { id: policyId } }
        }
      }
      return undefined
    }

    const tunnelParts = subParts(pathname, `${accountPrefix}/cfd_tunnel`)
    if (tunnelParts !== null) {
      if (tunnelParts.length === 0) {
        if (method === 'GET') return { result: tunnels }
        if (method === 'POST') return { status: 201, result: { id: tunnelId, name: body.name } }
      } else if (tunnelParts.length === 2 && tunnelParts[1] === 'token' && method === 'GET') {
        return { result: tunnelToken }
      } else if (tunnelParts.length === 2 && tunnelParts[1] === 'configurations') {
        if (method === 'GET') return { result: { config: tunnelConfig } }
        if (method === 'PUT') return { result: {} }
      }
      return undefined
    }

    const dnsParts = subParts(pathname, `${zonePrefix}/dns_records`)
    if (dnsParts !== null) {
      if (dnsParts.length === 0) {
        if (method === 'GET') return { result: dnsRecords }
        if (method === 'POST') return { status: 201, result: { id: 'dns-1' } }
      } else if (dnsParts.length === 1) {
        const dnsId = decodeURIComponent(dnsParts[0])
        if (method === 'PATCH') return { result: {} }
        if (method === 'DELETE') return { result: { id: dnsId } }
      }
      return undefined
    }

    return undefined
  }

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    const call = {
      method,
      pathname,
      path: pathname,
      query: parsed.searchParams,
      search: parsed.search,
      url: parsed.href,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: init.headers,
      redirect: init.redirect,
      signal: init.signal,
    }
    calls.push(call)

    let out = typeof onRequest === 'function' ? await onRequest(call, state, calls) : undefined
    if (out === undefined) {
      const override = lookupOverride(overrides, method, pathname)
      out = typeof override === 'function' ? await override(call, state, calls) : override
    }
    if (out === undefined && defaults) {
      out = handleDefaultRoute(call)
    }
    if (out === undefined) {
      throw new Error(`unexpected request: ${method} ${pathname}${parsed.search}`)
    }

    // Mirror Cloudflare's server-side name filter for the shared tunnel name.
    if (
      filterTunnelsByName
      && method === 'GET'
      && pathname === `${accountPrefix}/cfd_tunnel`
      && call.query.has('name')
    ) {
      const wanted = call.query.get('name')
      if (Array.isArray(out.payload?.result)) {
        out = { ...out, payload: { ...out.payload, result: out.payload.result.filter((tunnel) => tunnel?.name === wanted) } }
      } else if (Array.isArray(out.result)) {
        out = { ...out, result: out.result.filter((tunnel) => tunnel?.name === wanted) }
      }
    }

    return toResponse(out)
  }

  return { fetchImpl, calls, state, reset }
}

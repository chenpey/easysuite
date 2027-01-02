import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CLEANUP_URL,
  CONFIG_URL,
  PROVISION_URL,
  deferred,
  findElement,
  hostnameInput,
  jsonResponse,
  mountSettings,
  nonJsonResponse,
  noticeOf,
  serverState,
  tokenInput,
} from '../test-support/client-harness.mjs'

test('overlapping config loads only apply the latest ticket and late old success or failure is ignored', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverB = serverState({ enabled: false, publicHostname: 'b.example.com', apiTokenConfigured: true })
  const first = deferred()
  const second = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return first.promise
      if (getCount === 2) return second.promise
      throw new Error('unexpected GET')
    },
  })
  const firstSignal = page.fetchCalls[0].signal
  await page.setView('summary')
  assert.equal(firstSignal.aborted, true)
  await page.setView('page')
  const gets = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)
  assert.equal(gets.length, 2)
  second.resolve(jsonResponse(serverB))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  await page.changeText('cfr-api-token', 'keep-token')
  first.resolve(jsonResponse({ ...serverA, config: { ...serverA.config, publicHostname: 'stale.example.com' } }))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com'); assert.equal(tokenInput(page).props.value, 'keep-token'); assert.equal(noticeOf(page), undefined)
  const failFirst = deferred()
  const failSecond = deferred()
  let failGets = 0
  const failing = await mountSettings(serverA, {
    getResponse: () => {
      failGets += 1
      if (failGets === 1) return failFirst.promise
      if (failGets === 2) return failSecond.promise
      throw new Error('unexpected GET')
    },
  })
  await failing.setView('summary')
  await failing.setView('page')
  failSecond.resolve(jsonResponse(serverB))
  await failing.settle()
  await failing.changeText('cfr-api-token', 'keep-token')
  failFirst.resolve(jsonResponse({ ok: false, error: 'old failure' }, 500))
  await failing.settle()
  assert.equal(hostnameInput(failing).props.value, 'b.example.com'); assert.equal(tokenInput(failing).props.value, 'keep-token'); assert.equal(findElement(failing.tree, (node) => node.props?.role === 'alert'), undefined)
})

test('retry after a failed load only allows the newest attempt to succeed', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverB = serverState({ enabled: false, publicHostname: 'b.example.com' })
  const serverC = serverState({ enabled: false, publicHostname: 'c.example.com' })
  const retryA = deferred()
  const retryB = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return jsonResponse({ ok: false, error: 'first boom' }, 500)
      if (getCount === 2) return retryA.promise
      if (getCount === 3) return retryB.promise
      throw new Error('unexpected GET')
    },
  })
  assert.equal(noticeOf(page).props.children, 'loadFailed: first boom')
  const retryButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'retry')
  retryButton.props.onClick()
  retryButton.props.onClick()
  await page.settle()
  const gets = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)
  assert.equal(gets.length, 3); assert.equal(gets[1].signal.aborted, true); assert.equal(gets[2].signal.aborted, false)
  retryB.resolve(jsonResponse(serverC))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'c.example.com')
  await page.changeText('cfr-api-token', 'keep-token')
  retryA.resolve(jsonResponse(serverB))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'c.example.com'); assert.equal(tokenInput(page).props.value, 'keep-token')
})

test('partial provision refresh aborts the older GET, applies server state, and keeps the typed token', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const refreshed = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const stale = serverState({ enabled: false, publicHostname: 'stale.example.com' })
  const oldLoad = deferred()
  const refresh = deferred()
  let getCount = 0
  const page = await mountSettings(initial, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return jsonResponse(initial)
      if (getCount === 2) return oldLoad.promise
      if (getCount === 3) return refresh.promise
      throw new Error('unexpected GET')
    },
    postResponse: async () => jsonResponse({
      ok: false,
      code: 'state-read-failed',
      error: 'partial save failed',
      partial: true,
      partialDetails: ['state: failed'],
    }, 500),
  })
  await page.changeText('cfr-api-token', 'kept-token')
  const provisionButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  await page.setView('summary')
  await page.setView('page')
  const oldSignal = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)[1].signal
  await provisionButton.props.onClick()
  await page.settle()
  assert.equal(oldSignal.aborted, true)
  const gets = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)
  assert.equal(gets.length, 3); assert.notEqual(gets[2].signal, oldSignal)
  oldLoad.resolve(jsonResponse(stale))
  await page.settle()
  refresh.resolve(jsonResponse(refreshed))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'dsh.example.com'); assert.equal(tokenInput(page).props.value, 'kept-token'); assert.equal(noticeOf(page).props.children, 'partial save failed state: failed')
  assert.equal(noticeOf(page).props.role, 'alert')
  assert.equal(page.pendingTimers().length, 0)
})

test('partial refresh failure or non-JSON keeps the partial error notice, inputs and previous view', async () => {
  for (const makeRefresh of [
    () => jsonResponse({ ok: false, error: 'refresh failed' }, 500),
    () => nonJsonResponse(502),
    () => { const d = deferred(); d.reject(new Error('network down')); return d.promise },
  ]) {
    const initial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
    let getCount = 0
    const page = await mountSettings(initial, {
      getResponse: () => ++getCount === 1 ? jsonResponse(initial) : makeRefresh(),
      postResponse: async () => jsonResponse({ ok: false, code: 'state-read-failed', error: 'partial save failed', partial: true, partialDetails: ['state: down'] }, 500),
    })
    await page.changeText('cfr-api-token', 'kept-token')
    await page.clickProvision()
    assert.equal(noticeOf(page).props.children, 'partial save failed state: down'); assert.equal(hostnameInput(page).props.value, 'dsh.example.com'); assert.equal(tokenInput(page).props.value, 'kept-token')
    assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-loading'), undefined)
  }
})

for (const scenario of [
  {
    name: 'disable',
    button: 'disable',
    initial: serverState({ enabled: true, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    response: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    url: CONFIG_URL,
    notice: 'disabledDone',
    host: 'a.example.com',
  },
  {
    name: 'provision',
    button: 'provision',
    initial: serverState({ enabled: false, publicHostname: 'new.example.com' }),
    response: { ...serverState({ enabled: true, publicHostname: 'new.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }), provision: { accessAppReused: false, apiTokenSaved: true, ownerEmail: 'owner@example.com' } },
    url: PROVISION_URL,
    notice: 'provisioned',
    host: 'new.example.com',
  },
  {
    name: 'cleanup',
    button: 'cleanup',
    initial: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    response: { ...serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } },
    url: CLEANUP_URL,
    notice: 'cleanupDeleted',
    host: 'a.example.com',
  },
]) {
  test(`a successful ${scenario.name} aborts an older GET and its late response cannot roll back state`, async () => {
    const stale = serverState({ enabled: false, publicHostname: 'stale.example.com' })
    const oldLoad = deferred()
    let getCount = 0
    const page = await mountSettings(scenario.initial, {
      getResponse: () => {
        getCount += 1
        if (getCount === 1) return jsonResponse(scenario.initial)
        if (getCount === 2) return oldLoad.promise
        throw new Error('unexpected GET')
      },
      postResponse: async (url) => { assert.equal(url, scenario.url) ; return jsonResponse(scenario.response) },
    })
    await page.changeText('cfr-api-token', 'posted-token')
    const button = findElement(page.tree, (node) => node.type === 'button' && node.props.children === scenario.button)
    await page.setView('summary')
    await page.setView('page')
    const oldSignal = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)[1].signal
    assert.equal(oldSignal.aborted, false)
    await button.props.onClick()
    await page.settle()
    assert.equal(oldSignal.aborted, true); assert.equal(hostnameInput(page).props.value, scenario.host); assert.equal(tokenInput(page).props.value, '')
    assert.ok(String(noticeOf(page).props.children).startsWith(scenario.notice))
    oldLoad.resolve(jsonResponse(stale))
    await page.settle()
    assert.equal(hostnameInput(page).props.value, scenario.host); assert.ok(String(noticeOf(page).props.children).startsWith(scenario.notice))
  })
}

test('leaving the page and unmounting abort in-flight loads; late responses are ignored and remount starts fresh', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverC = serverState({ enabled: false, publicHostname: 'c.example.com' })
  const pending = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return jsonResponse(serverA)
      if (getCount === 2) return pending.promise
      return jsonResponse(serverC)
    },
  })
  const initialSignal = page.fetchCalls[0].signal
  await page.setView('summary')
  assert.equal(initialSignal.aborted, true)
  await page.setView('page')
  const second = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)[1]
  await page.setView('summary')
  assert.equal(second.signal.aborted, true); assert.equal(page.tree, 'summary')
  assert.equal(page.pendingTimers().length, 0)
  pending.resolve(jsonResponse(serverState({ enabled: false, publicHostname: 'stale.example.com' })))
  await page.settle()
  assert.equal(page.tree, 'summary')
  await page.setView('page')
  assert.equal(hostnameInput(page).props.value, 'c.example.com')
  let abortSeen = 0
  const mounted = await mountSettings(serverA, {
    getResponse: (url, init) => {
      const attempt = deferred()
      init.signal.addEventListener('abort', () => {
        abortSeen += 1
        const error = new Error('aborted')
        error.name = 'AbortError'
        attempt.reject(error)
      })
      return attempt.promise
    },
  })
  const signal = mounted.fetchCalls[0].signal
  mounted.unmount()
  assert.equal(signal.aborted, true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(abortSeen, 1)
  assert.equal(mounted.pendingTimers().length, 0)
  const remounted = await mountSettings(serverA, {
    getResponse: () => jsonResponse(serverState({ enabled: false, publicHostname: 'fresh.example.com' })),
  })
  assert.equal(hostnameInput(remounted).props.value, 'fresh.example.com')
})

for (const scenario of [
  {
    name: 'disable',
    initial: serverState({ enabled: true, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    button: 'disable',
    timeoutMs: 30000,
    busyLabel: 'disabling',
    success: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    expected: 'disabledDone',
  },
  {
    name: 'provision',
    initial: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    button: 'provision',
    timeoutMs: 310000,
    busyLabel: 'provisioning',
    success: { ...serverState({ enabled: true, publicHostname: 'b.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }), provision: { accessAppReused: false, accessPoliciesUnchanged: false, accessPoliciesUpdated: false, apiTokenSaved: true } },
    expected: 'provisioned',
  },
  {
    name: 'cleanup',
    initial: serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }),
    button: 'cleanup',
    timeoutMs: 190000,
    busyLabel: 'cleaning',
    success: { ...serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } },
    expected: 'cleanupDeleted',
  },
]) {
  test(`a hanging ${scenario.name} write times out after its budget, releases the lock, and can be retried`, async () => {
    const first = deferred()
    let postCount = 0
    const page = await mountSettings(scenario.initial, {
      postResponse: async () => {
        postCount += 1
        if (postCount === 1) return first.promise
        return jsonResponse(scenario.success)
      },
    })
    if (scenario.before !== undefined) await scenario.before(page)
    const click = () => scenario.button === 'disable' ? page.clickDisable() : scenario.button === 'provision' ? page.clickProvision() : page.clickCleanup()
    await click()
    assert.equal(postCount, 1)
    const firstSignal = page.fetchCalls.filter((call) => call.method === 'POST')[0].signal
    let aborted = 0
    firstSignal.addEventListener('abort', () => { aborted += 1 })
    const timers = page.pendingTimers()
    assert.equal(timers.length, 1); assert.equal(timers[0].ms, scenario.timeoutMs)
    const busyButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === scenario.busyLabel)
    assert.ok(busyButton); assert.equal(busyButton.props.disabled, true)
    await page.fireTimer(timers[0].id)
    assert.equal(firstSignal.aborted, true); assert.equal(aborted, 1)
    assert.equal(page.pendingTimers().length, 0)
    const timeoutNotice = noticeOf(page)
    assert.equal(timeoutNotice.props.role, 'alert'); assert.equal(timeoutNotice.props.children, 'requestTimeout')
    assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === scenario.busyLabel), undefined)
    const postsAfterTimeout = await click()
    assert.equal(postsAfterTimeout.length, 2)
    assert.equal(page.pendingTimers().length, 0)
    assert.ok(String(noticeOf(page).props.children).startsWith(scenario.expected))
  })
}

test('a late timed-out provision response cannot touch the UI and its finally cannot release the newer write lock', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const stale = { ...serverState({ enabled: true, publicHostname: 'stale.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: false }), provision: { accessAppReused: false, apiTokenSaved: true } }
  const fresh = { ...serverState({ enabled: true, publicHostname: 'b.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true, tokenSource: 'stored' }), provision: { accessAppReused: false, accessPoliciesUnchanged: false, accessPoliciesUpdated: false, apiTokenSaved: true, ownerEmail: 'owner@example.com' } }
  const first = deferred()
  const second = deferred()
  let postCount = 0
  const page = await mountSettings(initial, {
    postResponse: async () => {
      postCount += 1
      return postCount === 1 ? first.promise : second.promise
    },
  })
  await page.changeText('cfr-api-token', 'pasted-token')
  await page.clickProvision()
  const firstTimer = page.pendingTimers()[0]
  assert.equal(firstTimer.ms, 310000)
  await page.fireTimer(firstTimer.id)
  assert.equal(noticeOf(page).props.children, 'requestTimeout')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  await page.clickProvision()
  assert.equal(postCount, 2)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 310000)
  first.resolve(jsonResponse(stale))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'a.example.com')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  assert.equal(noticeOf(page), undefined)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 1)
  const busy = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provisioning')
  assert.ok(busy); assert.equal(busy.props.disabled, true)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 310000)
  second.resolve(jsonResponse(fresh))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  assert.equal(tokenInput(page).props.value, '')
  assert.ok(String(noticeOf(page).props.children).startsWith('provisioned'))
  assert.ok(String(noticeOf(page).props.children).includes('owner@example.com'))
  assert.equal(page.pendingTimers().length, 0)
  const idle = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  assert.ok(idle); assert.equal(idle.props.disabled, false)
})

test('a late timed-out cleanup response cannot clear new input and its finally cannot release the newer write lock', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const stale = { ...serverState({ enabled: false, publicHostname: 'stale.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } }
  const fresh = { ...serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } }
  const first = deferred()
  const second = deferred()
  let postCount = 0
  const page = await mountSettings(initial, {
    postResponse: async () => {
      postCount += 1
      return postCount === 1 ? first.promise : second.promise
    },
  })
  await page.changeText('cfr-api-token', 'pasted-token')
  await page.clickCleanup()
  const firstTimer = page.pendingTimers()[0]
  assert.equal(firstTimer.ms, 190000)
  await page.fireTimer(firstTimer.id)
  assert.equal(noticeOf(page).props.children, 'requestTimeout')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  await page.clickCleanup()
  assert.equal(postCount, 2)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 190000)
  first.resolve(jsonResponse(stale))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'dsh.example.com')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  assert.equal(noticeOf(page), undefined)
  const busy = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'cleaning')
  assert.ok(busy); assert.equal(busy.props.disabled, true)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 190000)
  second.resolve(jsonResponse(fresh))
  await page.settle()
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(noticeOf(page).props.children, 'cleanupDeleted')
  assert.equal(page.pendingTimers().length, 0)
})

test('leaving the page aborts in-flight provision and cleanup writes; late responses cannot overwrite fresh inputs', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const fresh = serverState({ enabled: false, publicHostname: 'fresh.example.com', apiTokenConfigured: true })
  const pendingProvision = deferred()
  let getCount = 0
  const page = await mountSettings(initial, {
    getResponse: () => ++getCount === 1 ? jsonResponse(initial) : jsonResponse(fresh),
    postResponse: async (url) => { assert.equal(url, PROVISION_URL); return pendingProvision.promise },
  })
  await page.changeText('cfr-api-token', 'old-token')
  await page.clickProvision()
  const provisionSignal = page.fetchCalls.filter((call) => call.method === 'POST')[0].signal
  assert.equal(provisionSignal.aborted, false)
  assert.equal(page.pendingTimers().length, 1)
  await page.setView('summary')
  assert.equal(page.tree, 'summary')
  assert.equal(provisionSignal.aborted, true)
  assert.equal(page.pendingTimers().length, 0)
  await page.setView('page')
  assert.equal(hostnameInput(page).props.value, 'fresh.example.com')
  assert.equal(tokenInput(page).props.value, '')
  const provisionButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  assert.equal(provisionButton.props.disabled, false)
  await page.changeText('cfr-public-hostname', 'new.example.com')
  await page.changeText('cfr-api-token', 'new-token')
  pendingProvision.resolve(jsonResponse({ ...serverState({ enabled: true, publicHostname: 'stale.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: false }), provision: { accessAppReused: false, apiTokenSaved: true } }))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'new.example.com')
  assert.equal(tokenInput(page).props.value, 'new-token')
  assert.equal(noticeOf(page), undefined)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 2)
  const initialClean = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const pendingCleanup = deferred()
  let cleanGets = 0
  const cleaning = await mountSettings(initialClean, {
    getResponse: () => { cleanGets += 1; return jsonResponse(initialClean) },
    postResponse: async (url) => { assert.equal(url, CLEANUP_URL); return pendingCleanup.promise },
  })
  await cleaning.clickCleanup()
  const cleanupSignal = cleaning.fetchCalls.filter((call) => call.method === 'POST')[0].signal
  assert.equal(cleaning.pendingTimers().length, 1)
  await cleaning.setView('summary')
  assert.equal(cleanupSignal.aborted, true)
  assert.equal(cleaning.pendingTimers().length, 0)
  await cleaning.setView('page')
  assert.equal(cleanGets, 2)
  await cleaning.changeText('cfr-api-token', 'new-token')
  pendingCleanup.resolve(jsonResponse({ ...serverState({ enabled: false, publicHostname: 'stale.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } }))
  await cleaning.settle()
  assert.equal(hostnameInput(cleaning).props.value, 'dsh.example.com')
  assert.equal(tokenInput(cleaning).props.value, 'new-token')
  assert.equal(noticeOf(cleaning), undefined)
  assert.equal(cleaning.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 2)
})

test('unmounting aborts an in-flight disable write and clears its timer without a cancel notice', async () => {
  let abortSeen = 0
  const page = await mountSettings(serverState({ enabled: true, publicHostname: 'a.example.com', apiTokenConfigured: true }), {
    postResponse: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        abortSeen += 1
        const error = new Error('aborted'); error.name = 'AbortError'
        reject(error)
      })
    }),
  })
  await page.clickDisable()
  const signal = page.fetchCalls.filter((call) => call.method === 'POST')[0].signal
  assert.equal(signal.aborted, false)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 30000)
  page.unmount()
  assert.equal(signal.aborted, true)
  assert.equal(abortSeen, 1)
  assert.equal(page.pendingTimers().length, 0)
  await new Promise((resolve) => setTimeout(resolve, 0))
})

test('a config load that never resolves times out after 30s, aborts the GET, and can be retried', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverB = serverState({ enabled: false, publicHostname: 'b.example.com', apiTokenConfigured: true })
  const stale = serverState({ enabled: false, publicHostname: 'stale.example.com' })
  const first = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return first.promise
      return jsonResponse(serverB)
    },
  })
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-loading'))
  const firstCall = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)[0]
  assert.equal(firstCall.signal.aborted, false)
  const pending = page.pendingTimers()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].ms, 30000)
  await page.fireTimer(pending[0].id)
  assert.equal(firstCall.signal.aborted, true)
  assert.equal(page.pendingTimers().length, 0)
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.equal(alert.props.children, 'loadFailed: requestTimeout')
  const retryButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'retry')
  assert.ok(retryButton)
  retryButton.props.onClick()
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(page.pendingTimers().length, 0)
  // A late response from the timed-out GET cannot overwrite the retried state.
  await page.changeText('cfr-api-token', 'keep-token')
  first.resolve(jsonResponse(stale))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  assert.equal(tokenInput(page).props.value, 'keep-token')
  assert.equal(noticeOf(page), undefined)
})

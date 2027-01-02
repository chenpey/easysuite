import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PLUGINS_URL,
  UPDATE_URL,
  deferred,
  findAllElements,
  findElement,
  hostnameInput,
  jsonResponse,
  mountSettings,
  nonJsonResponse,
  noticesOf,
  sectionTitles,
  serverState,
  updateBannerLines,
  updateBannerOf,
} from '../test-support/client-harness.mjs'

function pluginEntry(name, version, latest) {
  return { name, version, spec: `github:chenpey/${name}`, latest, hasUpdate: typeof latest === 'string' && latest !== version }
}
function pluginList(plugins) {
  return async () => jsonResponse({ ok: true, checkedAt: 0, plugins })
}
function pluginRows(page) {
  return findAllElements(page.tree, (node) => node.props?.className === 'cfr-plugin-row').map((row) => ({
    name: findElement(row, (node) => node.props?.className === 'cfr-plugin-name')?.props.children,
    versions: findElement(row, (node) => node.props?.className === 'cfr-plugin-versions')?.props.children,
    button: findElement(row, (node) => node.type === 'button'),
    notice: findElement(row, (node) => node.type === 'p' && String(node.props?.className ?? '').includes('cfr-notice')),
  }))
}
function pluginRow(page, name) {
  const row = pluginRows(page).find((item) => item.name === name)
  assert.ok(row, `the settings page renders the ${name} plugin row`)
  return row
}
async function clickPluginRow(page, name) {
  const row = pluginRow(page, name)
  assert.ok(row.button, `the ${name} row renders its update button`)
  row.button.props.onClick()
  await page.settle()
}

test('the self-authored plugins section shows only installed editable plugins and stays silent on list failures', async () => {
  const zh = (await mountSettings(serverState(), { useDictionary: true, locale: 'zh' })).dictionaries.zh
  const baseTitles = [zh.sectionGuide, zh.sectionAuto, zh.sectionCleanup, zh.sectionPush]
  const hiddenCases = [
    { label: 'empty list', response: undefined },
    { label: 'EasyDSH only', response: pluginList([pluginEntry('easydsh', '0.15.0', '0.15.0')]) },
    { label: 'list check failed', response: async () => jsonResponse({ ok: false, code: 'update-unavailable', error: '服务端原始说明' }, 503) },
    { label: 'non-object plugins', response: async () => jsonResponse({ ok: true, checkedAt: 0, plugins: 'nope' }) },
    { label: 'row without a package spec', response: async () => jsonResponse({ ok: true, checkedAt: 0, plugins: [{ name: 'easydev', version: '0.4.0', latest: '0.5.0' }] }) },
    { label: 'row with a non-string version', response: pluginList([pluginEntry('easydev', '0.4.0', '0.5.0'), { name: 'easyfoo', version: 3, spec: 'github:chenpey/easyfoo', latest: null }]) },
    { label: 'non-JSON answer', response: async () => nonJsonResponse(502) },
    { label: 'network failure', response: async () => { throw new Error('offline') } },
  ]
  for (const scenario of hiddenCases) {
    const page = await mountSettings(serverState(), {
      useDictionary: true,
      locale: 'zh',
      ...(scenario.response === undefined ? {} : { pluginsResponse: scenario.response }),
    })
    assert.equal(page.fetchCalls.filter((call) => call.url === PLUGINS_URL).length, 1, scenario.label)
    assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-owned-plugins-heading'), undefined, scenario.label)
    assert.deepEqual(sectionTitles(page), baseTitles, scenario.label)
    assert.deepEqual(noticesOf(page), [], `${scenario.label}: no global banner or notice surfaces`)
    assert.ok(hostnameInput(page), scenario.label)
  }

  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    pluginsResponse: pluginList([
      pluginEntry('easydsh', '0.15.0', '0.15.0'),
      pluginEntry('easydev', '0.4.0', '0.5.0'),
      pluginEntry('easyfoo', '0.1.0', null),
    ]),
  })
  const dict = page.dictionaries.zh
  assert.deepEqual(sectionTitles(page), [...baseTitles, dict.sectionOwnedPlugins])
  assert.deepEqual(
    findAllElements(page.tree, (node) => node.type === 'section').map((node) => node.props['aria-labelledby']),
    ['cfr-guide-heading', 'cfr-auto-heading', 'cfr-cleanup-heading', 'cfr-push-heading', 'cfr-owned-plugins-heading'],
    'the push section and owned plugins section sit below Disable & cleanup',
  )
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-owned-plugins-heading').props.children, dict.sectionOwnedPlugins)
  const rows = pluginRows(page)
  assert.deepEqual(rows.map((row) => row.name), ['easydev', 'easyfoo'], 'EasyDSH stays with the top update banner')
  assert.equal(rows[0].versions, `${dict.ownedPluginInstalled} 0.4.0 · ${dict.ownedPluginLatest} 0.5.0`)
  assert.equal(rows[1].versions, `${dict.ownedPluginInstalled} 0.1.0 · ${dict.ownedPluginLatest} ${dict.ownedPluginVersionUnknown}`)
  assert.equal(rows[0].button.props.children, dict.ownedPluginUpdateAction)
  assert.equal(rows[0].button.props.disabled, false)
  assert.equal(rows[1].button.props.disabled, false)
  assert.deepEqual(noticesOf(page), [])
  const listGets = page.fetchCalls.filter((call) => call.url === PLUGINS_URL)
  assert.equal(listGets.length, 1)
  assert.equal(listGets[0].method, 'GET')
  assert.equal(listGets[0].credentials, 'same-origin')
  assert.equal(listGets[0].cache, 'no-store')

  const en = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    pluginsResponse: pluginList([pluginEntry('easydsh', '0.15.0', '0.15.0'), pluginEntry('easydev', '0.4.0', '0.5.0')]),
  })
  assert.equal(pluginRow(en, 'easydev').versions, 'Installed 0.4.0 · Latest 0.5.0')
  assert.equal(pluginRow(en, 'easydev').button.props.children, 'Update')
})

test('a plugin row update posts its package name, reports the restart requirement and keeps the installed version frozen until restart', async () => {
  let reloads = 0
  let listGets = 0
  const pendingUpdate = deferred()
  const pluginsResponse = async () => {
    listGets += 1
    return jsonResponse({ ok: true, checkedAt: 0, plugins: [pluginEntry('easydsh', '0.15.0', '0.15.0'), pluginEntry('easydev', '0.4.0', '0.5.0'), pluginEntry('easyfoo', '0.1.0', null)] })
  }
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    location: { reload() { reloads += 1 } },
    pluginsResponse,
    postResponse: async (url, init) => {
      assert.equal(url, UPDATE_URL)
      const body = JSON.parse(init.body)
      if (body.name === 'easyfoo') return jsonResponse({ ok: true, name: 'easyfoo', status: 'up-to-date', before: '0.1.0', after: '0.1.0' }, 200)
      assert.deepEqual(body, { name: 'easydev' }, 'the row posts its own package name')
      return pendingUpdate.promise
    },
  })
  const zh = page.dictionaries.zh
  assert.equal(listGets, 1)

  const row = pluginRow(page, 'easydev')
  row.button.props.onClick()
  await page.settle()
  assert.equal(pluginRow(page, 'easydev').button.props.disabled, true)
  assert.equal(pluginRow(page, 'easydev').button.props.children, zh.updatingPlugin)
  assert.equal(pluginRow(page, 'easyfoo').button.props.disabled, true, 'the single-flight lock covers every row')
  assert.equal(pluginRow(page, 'easyfoo').button.props.children, zh.ownedPluginUpdateAction)
  assert.equal(pluginRow(page, 'easydev').notice.props.role, 'status')
  assert.equal(pluginRow(page, 'easydev').notice.props.children, zh.updatingPlugin)
  assert.equal(pluginRow(page, 'easyfoo').notice, undefined)
  assert.equal(reloads, 0)
  assert.deepEqual(page.pendingTimers().map((timer) => timer.ms), [180000])

  pendingUpdate.resolve(jsonResponse({ ok: true, name: 'easydev', status: 'updated', before: '0.4.0', after: '0.5.0' }, 200))
  await page.settle()
  assert.equal(reloads, 0, 'a plugin row update never reloads the whole page')
  assert.deepEqual(page.pendingTimers(), [])
  assert.equal(pluginRow(page, 'easydev').notice.props.role, 'status')
  assert.equal(pluginRow(page, 'easydev').notice.props.children, zh.ownedPluginUpdated)
  assert.equal(zh.ownedPluginUpdated, '插件已更新，必须重启 DSH，新版本才会生效；该插件可能仍需按其说明执行同步步骤。')
  assert.equal(page.dictionaries.en.ownedPluginUpdated, 'Plugin updated; DSH must be restarted for the new version to take effect. The plugin may still need its own sync step.')
  assert.equal(pluginRow(page, 'easydev').button.props.disabled, false)
  assert.equal(pluginRow(page, 'easydev').button.props.children, zh.ownedPluginUpdateAction)
  assert.equal(pluginRow(page, 'easydev').versions, `${zh.ownedPluginInstalled} 0.4.0 · ${zh.ownedPluginLatest} 0.5.0`, 'the row keeps showing the version DSH loaded at startup until a restart')
  assert.equal(listGets, 1, 'a finished row update never refetches the list before a restart')
  assert.equal(noticesOf(page).length, 1, 'only the row notice is shown')
  assert.equal(updateBannerOf(page), undefined, 'the EasyDSH banner stays untouched by a row update')

  // The other row is already up to date (200): localized notice, no cross-row bleed.
  await clickPluginRow(page, 'easyfoo')
  assert.deepEqual(
    page.fetchCalls.filter((call) => call.method === 'POST').map((call) => call.body),
    [{ name: 'easydev' }, { name: 'easyfoo' }],
  )
  assert.equal(pluginRow(page, 'easyfoo').notice.props.role, 'status')
  assert.equal(pluginRow(page, 'easyfoo').notice.props.children, zh.pluginUpToDate)
  assert.equal(pluginRow(page, 'easydev').notice.props.children, zh.ownedPluginUpdated, 'the other row keeps its own notice')
  assert.equal(pluginRow(page, 'easyfoo').versions, `${zh.ownedPluginInstalled} 0.1.0 · ${zh.ownedPluginLatest} ${zh.ownedPluginVersionUnknown}`)
  assert.equal(pluginRow(page, 'easyfoo').button.props.disabled, false)
  assert.equal(pluginRow(page, 'easydev').button.props.disabled, false)
  assert.equal(listGets, 1, 'an up-to-date row does not refetch the list')
  assert.deepEqual(page.pendingTimers(), [])
  assert.equal(reloads, 0)
})

test('row update failures and request timeouts isolate the other row and release the lock', async () => {
  const list = pluginList([pluginEntry('easydsh', '0.15.0', '0.15.0'), pluginEntry('easydev', '0.4.0', '0.5.0'), pluginEntry('easyfoo', '0.1.0', null)])
  const scenarios = [
    { label: 'update failed 502', status: 502, body: { ok: false, code: 'update-failed', error: 'pnpm error' }, expectedKey: null },
    { label: 'update timeout 504', status: 504, body: { ok: false, code: 'update-timeout', error: '超时' }, expectedKey: 'pluginUpdateTimeout' },
    { label: 'auth 401', status: 401, body: { ok: false, error: 'Unauthorized' }, expectedKey: 'pluginUpdateAuthRequired' },
    { label: 'auth 403', status: 403, body: { ok: false, code: 'owner-only', error: 'nope' }, expectedKey: 'pluginUpdateAuthRequired' },
    { label: 'legacy 202 reloading', status: 202, body: { ok: true, status: 'reloading', before: '0.4.0', after: '0.5.0' }, expectedKey: null },
  ]
  for (const scenario of scenarios) {
    for (const locale of ['zh', 'en']) {
      let reloads = 0
      const page = await mountSettings(serverState(), {
        useDictionary: true,
        locale,
        location: { reload() { reloads += 1 } },
        pluginsResponse: list,
        postResponse: async () => jsonResponse(scenario.body, scenario.status),
      })
      const dict = page.dictionaries[locale]
      await clickPluginRow(page, 'easydev')
      const notice = pluginRow(page, 'easydev').notice
      assert.ok(notice, `${locale}/${scenario.label}`)
      assert.equal(notice.props.role, 'alert', `${locale}/${scenario.label}`)
      const expectedText = scenario.expectedKey === null ? `${dict.pluginUpdateFailed} (HTTP ${scenario.status})` : dict[scenario.expectedKey]
      assert.equal(notice.props.children, expectedText, `${locale}/${scenario.label}`)
      if (locale === 'en') assert.doesNotMatch(notice.props.children, /[\u4e00-\u9fff]/, `${locale}/${scenario.label}`)
      assert.deepEqual(page.pendingTimers(), [], `${locale}/${scenario.label}`)
      assert.equal(pluginRow(page, 'easyfoo').notice, undefined, `${locale}/${scenario.label}: the other row has no notice`)
      assert.equal(noticesOf(page).length, 1, `${locale}/${scenario.label}: the global notice is untouched`)
      assert.equal(pluginRow(page, 'easydev').button.props.disabled, false, `${locale}/${scenario.label}`)
      assert.equal(pluginRow(page, 'easyfoo').button.props.disabled, false, `${locale}/${scenario.label}`)
      assert.equal(reloads, 0, `${locale}/${scenario.label}: no whole page reload`)
    }
  }

  // A request that never settles hits the 180s timeout, reports it and unlocks the row.
  const pending = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    pluginsResponse: list,
    postResponse: (_url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))
    }),
  })
  await clickPluginRow(pending, 'easydev')
  assert.equal(pluginRow(pending, 'easydev').button.props.disabled, true)
  assert.equal(pluginRow(pending, 'easydev').button.props.children, pending.dictionaries.zh.updatingPlugin)
  assert.deepEqual(pending.pendingTimers().map((timer) => timer.ms), [180000])
  pending.advanceClock(180000)
  await pending.fireTimer(pending.pendingTimers()[0].id)
  const timeoutNotice = pluginRow(pending, 'easydev').notice
  assert.equal(timeoutNotice.props.role, 'alert')
  assert.equal(timeoutNotice.props.children, pending.dictionaries.zh.requestTimeout)
  assert.deepEqual(pending.pendingTimers(), [])
  assert.equal(pluginRow(pending, 'easydev').button.props.disabled, false)
  assert.equal(pluginRow(pending, 'easyfoo').button.props.disabled, false)
  assert.equal(noticesOf(pending).length, 1, 'the global notice is untouched')

  // Leaving the page and unmounting both clear the in-progress row state and its timer.
  const leaving = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    pluginsResponse: list,
    postResponse: () => new Promise(() => {}),
  })
  await clickPluginRow(leaving, 'easydev')
  assert.equal(leaving.pendingTimers().length, 1)
  assert.equal(pluginRow(leaving, 'easydev').button.props.disabled, true, 'the row is locked while the request is in flight')
  await leaving.setView('summary')
  assert.deepEqual(leaving.pendingTimers(), [], 'leaving the page cancels the row timeout')
  await leaving.setView('page')
  assert.equal(pluginRow(leaving, 'easydev').button.props.disabled, false, 'leaving the page releases the row lock')
  assert.equal(pluginRow(leaving, 'easydev').button.props.children, leaving.dictionaries.zh.ownedPluginUpdateAction)
  await clickPluginRow(leaving, 'easydev')
  assert.equal(leaving.pendingTimers().length, 1)
  leaving.unmount()
  assert.deepEqual(leaving.pendingTimers(), [], 'unmounting cancels the row timeout')
})

test('row update failures map every server code to bilingual notices without leaking server prose', async () => {
  const list = pluginList([pluginEntry('easydev', '0.4.0', '0.5.0'), pluginEntry('easyfoo', '0.1.0', null)])
  const cases = [
    { code: 'dsh-busy', status: 409, key: 'pluginUpdateDshBusy' },
    { code: 'busy-unknown', status: 503, key: 'pluginUpdateBusyUnknown' },
    { code: 'package-not-allowed', status: 403, key: 'pluginUpdateNotAllowed' },
    { code: 'invalid-package-name', status: 400, key: 'pluginUpdateInvalidName' },
    { code: 'owner-only', status: 403, key: 'pluginUpdateAuthRequired' },
  ]
  for (const locale of ['zh', 'en']) {
    for (const scenario of cases) {
      const page = await mountSettings(serverState(), {
        useDictionary: true,
        locale,
        pluginsResponse: list,
        postResponse: async () => jsonResponse({ ok: false, code: scenario.code, error: '服务端原始说明' }, scenario.status),
      })
      const dict = page.dictionaries[locale]
      await clickPluginRow(page, 'easydev')
      const notice = pluginRow(page, 'easydev').notice
      assert.ok(notice, `${locale}/${scenario.code}`)
      assert.equal(notice.props.role, 'alert', `${locale}/${scenario.code}`)
      assert.equal(notice.props.children, dict[scenario.key], `${locale}/${scenario.code}`)
      assert.doesNotMatch(notice.props.children, /服务端原始说明/, `${locale}/${scenario.code}`)
      if (locale === 'en') assert.doesNotMatch(notice.props.children, /[\u4e00-\u9fff]/, `${locale}/${scenario.code}`)
      assert.equal(pluginRow(page, 'easyfoo').notice, undefined, `${locale}/${scenario.code}`)
      assert.deepEqual(page.pendingTimers(), [], `${locale}/${scenario.code}`)
      assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 1, `${locale}/${scenario.code}`)
      assert.equal(pluginRow(page, 'easydev').button.props.disabled, false, `${locale}/${scenario.code}`)
      assert.equal(pluginRow(page, 'easyfoo').button.props.disabled, false, `${locale}/${scenario.code}`)
    }
  }

  const { zh, en } = (await mountSettings(serverState(), { useDictionary: true, locale: 'zh' })).dictionaries
  for (const key of [
    'sectionOwnedPlugins', 'ownedPluginsIntro', 'ownedPluginInstalled', 'ownedPluginLatest',
    'ownedPluginVersionUnknown', 'ownedPluginUpdateAction', 'ownedPluginUpdated',
    'pluginUpdateDshBusy', 'pluginUpdateBusyUnknown', 'pluginUpdateNotAllowed', 'pluginUpdateInvalidName',
  ]) {
    assert.ok(zh[key]?.length > 0, `zh is missing ${key}`)
    assert.ok(en[key]?.length > 0, `en is missing ${key}`)
    assert.doesNotMatch(en[key], /[\u4e00-\u9fff]/, `en.${key} stays English-only`)
  }
  assert.equal(zh.sectionOwnedPlugins, '自写插件')
  assert.equal(en.sectionOwnedPlugins, 'Self-authored plugins')
  assert.equal(zh.ownedPluginUpdateAction, '更新')
  assert.equal(en.ownedPluginUpdateAction, 'Update')
  assert.equal(zh.pluginUpdateNotAllowed, '该插件不在允许更新的自写插件白名单中。')
  assert.equal(en.pluginUpdateNotAllowed, 'This plugin is not in the self-authored plugin allowlist.')
  assert.notEqual(zh.pluginUpdateNotAllowed, zh.pluginUpdateAuthRequired, 'an allowlist rejection never reads as an expired sign-in')
  assert.notEqual(en.pluginUpdateNotAllowed, en.pluginUpdateAuthRequired, 'an allowlist rejection never reads as an expired sign-in')

  // The EasyDSH update banner shares the same mapping, so the busy codes are localized there too.
  const bannerEn = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.14.0', installed: '0.14.0', latest: '0.15.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'dsh-busy', error: 'DSH 当前有正在运行的任务' }, 409),
  })
  await bannerEn.clickButton(bannerEn.dictionaries.en.updateNow)
  assert.equal(updateBannerOf(bannerEn).props.role, 'alert')
  assert.equal(updateBannerLines(bannerEn)[0], en.pluginUpdateDshBusy)
  assert.doesNotMatch(updateBannerLines(bannerEn)[0], /[\u4e00-\u9fff]/)
  const bannerZh = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.14.0', installed: '0.14.0', latest: '0.15.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'busy-unknown', error: '服务端原文' }, 503),
  })
  await bannerZh.clickButton(bannerZh.dictionaries.zh.updateNow)
  assert.equal(updateBannerOf(bannerZh).props.role, 'alert')
  assert.equal(updateBannerLines(bannerZh)[0], zh.pluginUpdateBusyUnknown)
})

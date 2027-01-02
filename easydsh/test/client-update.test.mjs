import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONFIG_URL,
  UPDATE_REFRESH_URL,
  UPDATE_URL,
  bannerComesFirst,
  deferred,
  findElement,
  hostnameInput,
  jsonResponse,
  mountSettings,
  nonJsonResponse,
  noticeOf,
  noticesOf,
  serverState,
  tokenInput,
  updateBannerLines,
  updateBannerOf,
  updateButtonOf,
} from '../test-support/client-harness.mjs'

// `updateResponse` for a page whose update succeeds: the mount-time check
// serves the pre-update frame and the post-update `?refresh=1` re-check serves
// the live frame derived from the profile on disk.
function updateFrames(mount, refresh) {
  return async (url) => jsonResponse(url === UPDATE_REFRESH_URL ? refresh : mount)
}
function updateAvailableFrame(current, installed, latest) {
  return { ok: true, current, installed, latest, hasUpdate: true, restartRequired: false, checkedAt: 1 }
}
function updateRefreshGets(page) {
  return page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_REFRESH_URL)
}

test('the single bundle Settings registration renders the update banner with the full style and one check', async () => {
  const page = await mountSettings(serverState({ enabled: true, publicHostname: 'dsh.example.com' }), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse(serverState({ enabled: false, publicHostname: 'dsh.example.com' })),
  })
  const banner = findElement(page.tree, (node) => node.type === 'div' && node.props?.className === 'cfr-update')
  assert.ok(banner, 'the update banner is rendered inside the bundle Settings tab')
  assert.equal(banner.props.role, 'status')
  const bannerText = findElement(banner, (node) => node.type === 'p' && node.props?.className === 'cfr-update-text')
  assert.ok(bannerText, 'the update banner renders the text paragraph')
  assert.match(bannerText.props.children, /0\.11\.0/)
  assert.match(bannerText.props.children, /0\.10\.8/)
  assert.match(bannerText.props.children, /easydsh-update/)
  const [bannerIntro, bannerCommand] = bannerText.props.children.split('\n')
  assert.equal(bannerIntro, 'EasyDSH 有新版本 0.11.0（当前 0.10.8），在终端运行下面命令获取更新：')
  assert.equal(bannerCommand, 'dsh plugin --profile desktop exec easydsh-update')
  const updateButton = findElement(banner, (node) => node.type === 'button' && node.props?.className === 'cfr-button cfr-update-button')
  assert.ok(updateButton, 'the update banner renders the one-click update button')
  assert.equal(updateButton.props.children, '直接更新')
  assert.equal(updateButton.props.disabled, false)
  assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined)
  const style = findElement(page.tree, (node) => node.type === 'style')
  assert.ok(style, 'the settings view injects the style that carries the banner rule')
  assert.match(String(style.props.children), /\.cfr-update \{/)
  assert.match(String(style.props.children), /\.cfr-update-text \{[^}]*white-space: pre-line/)
  // The banner stacks its lines on the left and keeps the button on the right;
  // error and up-to-date tones recolor it without changing its position.
  assert.match(String(style.props.children), /\.cfr-update-lines \{ display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; \}/)
  assert.match(String(style.props.children), /\.cfr-update-error \{ color: var\(--dsw-alias-state-error-primary\); \}/)
  assert.match(String(style.props.children), /\.cfr-update-ok \{ color: var\(--dsw-alias-state-success-primary\); \}/)
  // The banner is pinned under DSH's sticky page bar while the Settings tab scrolls,
  // stays below that bar (z-index 5), and falls back to normal flow on compact widths.
  const bannerRule = String(style.props.children).match(/\.cfr-update \{[^}]*\}/)?.[0] ?? ''
  assert.match(bannerRule, /position: sticky/)
  assert.match(bannerRule, /top: var\(--plugin-header-compact-height, 52px\)/)
  assert.match(bannerRule, /z-index: 4/)
  assert.match(String(style.props.children), /@media \(max-width: 767px\) \{ \.cfr-update \{ position: static;/)
  assert.ok(hostnameInput(page)); assert.ok(tokenInput(page))
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1)
  const posts = await page.clickDisable()
  assert.equal(posts.length, 1); assert.equal(posts[0].url, CONFIG_URL)
})

test('update reminder failures stay silent and leave the configuration form intact', async () => {
  for (const updateResponse of [
    async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: false, restartRequired: false, checkedAt: 1 }),
    async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: true, checkedAt: 1 }, 500),
    async () => nonJsonResponse(502),
    async () => { throw new Error('offline') },
    // A restart flag without the installed version, or an update flag without a
    // latest version, never renders an empty banner.
    async () => jsonResponse({ ok: true, current: '0.15.2', latest: null, hasUpdate: false, restartRequired: true, checkedAt: 1 }),
    async () => jsonResponse({ ok: true, current: '0.15.2', installed: '0.15.3', latest: '', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
  ]) {
    const page = await mountSettings(serverState(), { useDictionary: true, locale: 'zh', updateResponse })
    assert.equal(updateBannerOf(page), undefined)
    assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined)
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1)
    assert.ok(hostnameInput(page)); assert.ok(tokenInput(page))
  }
})

test('the update reminder is checked once per mount across view switches', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
  })
  const updateGets = () => page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length
  assert.equal(updateGets(), 1)
  await page.setView('summary')
  assert.equal(page.tree, page.dictionaries.zh.summary)
  await page.setView('page')
  assert.equal(updateGets(), 1)
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-update'))
})

test('the update reminder never checks outside the full page view', async () => {
  for (const view of ['summary', undefined]) {
    const page = await mountSettings(serverState(), {
      view,
      useDictionary: true,
      locale: 'zh',
      updateResponse: async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    })
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 0, String(view))
    assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-update'), undefined, String(view))
  }
})

test('clicking 直接更新 posts /easydsh/api/update and reports the installed version at the top banner', async () => {
  let reloads = 0
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    location: { reload() { reloads += 1 } },
    updateResponse: updateFrames(
      updateAvailableFrame('0.13.2', '0.13.2', '0.13.3'),
      { ok: true, current: '0.13.2', installed: '0.13.3', latest: '0.13.3', hasUpdate: false, restartRequired: true, checkedAt: 2 },
    ),
    postResponse: async (url) => {
      assert.equal(url, UPDATE_URL)
      return jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.13.2', after: '0.13.3' }, 200)
    },
  })
  const zh = page.dictionaries.zh
  assert.equal(page.dictionaries.en.pluginInstalledRestart, 'Version {version} is installed; restart DSH for it to take effect.')
  assert.deepEqual(updateBannerLines(page), [zh.updateAvailable.replace('{latest}', '0.13.3').replace('{current}', '0.13.2')])
  const posts = await page.clickButton(zh.updateNow)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, UPDATE_URL)
  const refreshGets = updateRefreshGets(page)
  assert.equal(refreshGets.length, 1, 'a successful update forces one ?refresh=1 re-check')
  assert.equal(refreshGets[0].cache, 'no-store')
  assert.equal(refreshGets[0].credentials, 'same-origin')
  assert.ok(bannerComesFirst(page), 'the update result stays in the top banner slot of .cfr-root')
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update')
  assert.deepEqual(updateBannerLines(page), ['已安装版本 0.13.3，重启 DSH 生效。'])
  assert.equal(updateBannerLines(page)[0], zh.pluginInstalledRestart.replace('{version}', '0.13.3'))
  assert.equal(updateButtonOf(page), undefined, 'a finished update offers no update button')
  assert.equal(noticeOf(page), undefined, 'nothing is written to the bottom notice slot')
  assert.deepEqual(noticesOf(page), [], 'no bottom notice of any kind appears')
  assert.deepEqual(page.pendingTimers(), [], 'a finished update leaves no timer behind')
  assert.equal(reloads, 0, 'an updated plugin never reloads the page')
})

test('the 直接更新 button shows updatingPlugin while the update request is in flight', async () => {
  const pendingPost = deferred()
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: updateFrames(
      updateAvailableFrame('0.13.2', '0.13.2', '0.13.3'),
      { ok: true, current: '0.13.2', installed: '0.13.3', latest: '0.13.3', hasUpdate: false, restartRequired: true, checkedAt: 2 },
    ),
    postResponse: () => pendingPost.promise,
  })
  const zh = page.dictionaries.zh
  updateButtonOf(page).props.onClick()
  await page.settle()
  assert.equal(updateButtonOf(page).props.children, zh.updatingPlugin)
  assert.equal(updateButtonOf(page).props.disabled, true)
  assert.equal(noticeOf(page), undefined, 'the in-progress state lives on the banner button, not in the bottom notice')
  assert.deepEqual(updateBannerLines(page), [zh.updateAvailable.replace('{latest}', '0.13.3').replace('{current}', '0.13.2')])
  assert.deepEqual(page.pendingTimers().map((timer) => timer.ms), [180000])
  assert.equal(updateRefreshGets(page).length, 0, 'no refresh is issued while the POST is still pending')
  pendingPost.resolve(jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.13.2', after: '0.13.3' }, 200))
  await page.settle()
  assert.equal(updateRefreshGets(page).length, 1)
  assert.deepEqual(updateBannerLines(page), ['已安装版本 0.13.3，重启 DSH 生效。'])
  assert.equal(updateButtonOf(page), undefined)
  assert.equal(noticeOf(page), undefined)
  assert.deepEqual(page.pendingTimers(), [])
})

test('an up-to-date answer from 直接更新 shows pluginUpToDate at the top banner when disk matches the running version', async () => {
  let reloads = 0
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    location: { reload() { reloads += 1 } },
    updateResponse: updateFrames(
      updateAvailableFrame('0.13.3', '0.13.3', '0.13.4'),
      { ok: true, current: '0.13.3', installed: '0.13.3', latest: '0.13.4', hasUpdate: false, restartRequired: false, checkedAt: 2 },
    ),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'up-to-date', before: '0.13.3', after: '0.13.3' }, 200),
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.updateNow)
  assert.equal(updateRefreshGets(page).length, 1)
  assert.ok(bannerComesFirst(page), 'the up-to-date result stays in the top banner slot of .cfr-root')
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update cfr-update-ok')
  assert.deepEqual(updateBannerLines(page), [zh.pluginUpToDate])
  assert.equal(updateButtonOf(page), undefined)
  assert.equal(noticeOf(page), undefined)
  assert.equal(reloads, 0)
  assert.deepEqual(page.pendingTimers(), [])
})

test('an up-to-date answer reports the pending restart when the disk already holds a newer version than the running DSH', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: updateFrames(
      updateAvailableFrame('0.13.2', '0.13.2', '0.13.3'),
      { ok: true, current: '0.13.2', installed: '0.13.3', latest: '0.13.3', hasUpdate: false, restartRequired: true, checkedAt: 2 },
    ),
    // The disk was already updated to 0.13.3 while this DSH still runs 0.13.2,
    // so pnpm answers up-to-date and the old defect claimed "already current".
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'up-to-date', before: '0.13.3', after: '0.13.3' }, 200),
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.updateNow)
  assert.equal(updateRefreshGets(page).length, 1)
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update')
  assert.deepEqual(updateBannerLines(page), ['已安装版本 0.13.3，重启 DSH 生效。'])
  assert.equal(updateBannerLines(page)[0].includes(zh.pluginUpToDate), false, 'never claims the plugin is current when a restart is pending')
  assert.equal(updateButtonOf(page), undefined)
  assert.equal(noticeOf(page), undefined)
  assert.deepEqual(page.pendingTimers(), [])
})

test('a failed post-update refresh falls back to the POST versions and drops the stale update offer', async () => {
  const failures = [
    ['HTTP 500', async () => jsonResponse({ ok: false, error: 'update check failed' }, 500)],
    ['non-JSON body', async () => nonJsonResponse(502)],
    ['network error', async () => { throw new Error('offline') }],
    ['non-object body', async () => jsonResponse('nope')],
    ['ok:false body', async () => jsonResponse({ ok: false })],
  ]
  for (const [label, fail] of failures) {
    const page = await mountSettings(serverState(), {
      useDictionary: true,
      locale: 'zh',
      updateResponse: async (url) => url === UPDATE_REFRESH_URL
        ? fail()
        : jsonResponse(updateAvailableFrame('0.13.2', '0.13.2', '0.13.3')),
      postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.13.2', after: '0.13.3' }, 200),
    })
    const zh = page.dictionaries.zh
    await page.clickButton(zh.updateNow)
    assert.equal(updateRefreshGets(page).length, 1, label)
    assert.equal(updateBannerOf(page).props.role, 'status', label)
    assert.equal(updateBannerOf(page).props.className, 'cfr-update', label)
    assert.deepEqual(updateBannerLines(page), [zh.pluginInstalledRestart.replace('{version}', '0.13.3')], label)
    assert.equal(updateButtonOf(page), undefined, `${label}: the stale update offer is gone`)
    assert.equal(noticeOf(page), undefined, label)
    assert.deepEqual(page.pendingTimers(), [], label)
  }
  // A hanging refresh times out, aborts, and falls back the same way.
  let refreshSignal = null
  const hanging = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: (url, init) => url === UPDATE_REFRESH_URL
      ? new Promise((_resolve, reject) => {
        refreshSignal = init.signal
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))
      })
      : jsonResponse(updateAvailableFrame('0.13.2', '0.13.2', '0.13.3')),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.13.2', after: '0.13.3' }, 200),
  })
  const zhHanging = hanging.dictionaries.zh
  await hanging.clickButton(zhHanging.updateNow)
  assert.deepEqual(hanging.pendingTimers().map((timer) => timer.ms), [15000], 'the refresh re-check carries its own timeout')
  hanging.advanceClock(15000)
  await hanging.fireTimer(hanging.pendingTimers()[0].id)
  assert.equal(refreshSignal.aborted, true)
  assert.deepEqual(updateBannerLines(hanging), [zhHanging.pluginInstalledRestart.replace('{version}', '0.13.3')])
  assert.equal(updateButtonOf(hanging), undefined)
  assert.deepEqual(hanging.pendingTimers(), [])
})

test('a failed post-update refresh on an up-to-date answer still reports the disk state from the POST versions', async () => {
  // Disk matches the running DSH: nothing to restart, the plugin is current.
  const current = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async (url) => url === UPDATE_REFRESH_URL
      ? jsonResponse({ ok: false, error: 'refresh failed' }, 500)
      : jsonResponse(updateAvailableFrame('0.13.3', '0.13.3', '0.13.4')),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'up-to-date', before: '0.13.3', after: '0.13.3' }, 200),
  })
  await current.clickButton(current.dictionaries.zh.updateNow)
  assert.equal(updateRefreshGets(current).length, 1)
  assert.equal(updateBannerOf(current).props.role, 'status')
  assert.equal(updateBannerOf(current).props.className, 'cfr-update cfr-update-ok')
  assert.deepEqual(updateBannerLines(current), [current.dictionaries.zh.pluginUpToDate])
  assert.equal(updateButtonOf(current), undefined)
  assert.equal(noticeOf(current), undefined)
  assert.deepEqual(current.pendingTimers(), [])

  // Disk already newer than the running DSH: the same failure reports the pending restart.
  const pending = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async (url) => url === UPDATE_REFRESH_URL
      ? nonJsonResponse(502)
      : jsonResponse(updateAvailableFrame('0.13.2', '0.13.2', '0.13.3')),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'up-to-date', before: '0.13.3', after: '0.13.3' }, 200),
  })
  await pending.clickButton(pending.dictionaries.zh.updateNow)
  assert.equal(updateRefreshGets(pending).length, 1)
  assert.deepEqual(updateBannerLines(pending), [pending.dictionaries.zh.pluginInstalledRestart.replace('{version}', '0.13.3')])
  assert.equal(updateBannerLines(pending)[0].includes(pending.dictionaries.zh.pluginUpToDate), false)
  assert.equal(updateButtonOf(pending), undefined)
  assert.deepEqual(pending.pendingTimers(), [])
})

test('a post-update refresh frame with both a pending restart and a newer upstream shows both lines and keeps the update button', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: updateFrames(
      updateAvailableFrame('0.15.2', '0.15.2', '0.15.3'),
      { ok: true, current: '0.15.2', installed: '0.15.3', latest: '0.15.4', hasUpdate: true, restartRequired: true, checkedAt: 2 },
    ),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.15.2', after: '0.15.3' }, 200),
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.updateNow)
  assert.equal(updateRefreshGets(page).length, 1)
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update')
  assert.deepEqual(updateBannerLines(page), [
    zh.pluginInstalledRestart.replace('{version}', '0.15.3'),
    zh.updateAvailable.replace('{latest}', '0.15.4').replace('{current}', '0.15.2'),
  ])
  assert.equal(updateButtonOf(page).props.children, zh.updateNow)
  assert.equal(updateButtonOf(page).props.disabled, false)
  assert.equal(noticeOf(page), undefined)
  assert.deepEqual(page.pendingTimers(), [])
})

test('a failed update POST never issues the post-update refresh GET', async () => {
  for (const scenario of [
    { label: 'in progress', status: 409, body: { ok: false, code: 'update-in-progress', error: 'busy' } },
    { label: 'failed', status: 502, body: { ok: false, code: 'update-failed', error: 'pnpm error' } },
    { label: 'unexpected success shape', status: 200, body: { ok: true, status: 'reloading', before: '0.13.2', after: '0.13.3' } },
  ]) {
    const page = await mountSettings(serverState(), {
      useDictionary: true,
      locale: 'zh',
      updateResponse: async () => jsonResponse(updateAvailableFrame('0.13.2', '0.13.2', '0.13.3')),
      postResponse: async () => jsonResponse(scenario.body, scenario.status),
    })
    await page.clickButton(page.dictionaries.zh.updateNow)
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1, scenario.label)
    assert.equal(updateRefreshGets(page).length, 0, `${scenario.label}: no refresh after a failed POST`)
    assert.equal(updateBannerOf(page).props.role, 'alert', scenario.label)
    assert.equal(updateButtonOf(page).props.children, page.dictionaries.zh.updateNow, scenario.label)
    assert.deepEqual(page.pendingTimers(), [], scenario.label)
  }
})

test('a pending restart reported by GET /update shows on page load without an update button', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.15.2', installed: '0.15.3', latest: null, hasUpdate: false, restartRequired: true, checkedAt: 1 }),
  })
  const zh = page.dictionaries.zh
  assert.ok(bannerComesFirst(page), 'the restart hint shows in the top banner slot of .cfr-root')
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update')
  assert.deepEqual(updateBannerLines(page), ['已安装版本 0.15.3，重启 DSH 生效。'])
  assert.equal(updateBannerLines(page)[0], zh.pluginInstalledRestart.replace('{version}', '0.15.3'))
  assert.equal(updateButtonOf(page), undefined, 'a disk that is already current offers no 直接更新 button')
  assert.deepEqual(noticesOf(page), [])
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1)
})

test('a pending restart with a newer upstream release shows both lines in the top banner and keeps the update button', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.15.2', installed: '0.15.3', latest: '0.15.4', hasUpdate: true, restartRequired: true, checkedAt: 1 }),
  })
  const zh = page.dictionaries.zh
  assert.deepEqual(updateBannerLines(page), [
    '已安装版本 0.15.3，重启 DSH 生效。',
    zh.updateAvailable.replace('{latest}', '0.15.4').replace('{current}', '0.15.2'),
  ])
  assert.equal(updateButtonOf(page).props.children, zh.updateNow)
  assert.equal(updateButtonOf(page).props.disabled, false)
  assert.equal(noticeOf(page), undefined)
})

test('plugin update errors (409 busy/in-progress, 502, 401/403, unexpected status) show an alert banner and release the lock', async () => {
  const failedEn = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'update-in-progress', error: '插件正在更新，请稍候再试。' }, 409),
  })
  await failedEn.clickButton(failedEn.dictionaries.en.updateNow)
  assert.ok(bannerComesFirst(failedEn), 'the failure shows in the top banner slot of .cfr-root')
  assert.equal(updateBannerOf(failedEn).props.role, 'alert')
  assert.equal(updateBannerOf(failedEn).props.className, 'cfr-update cfr-update-error')
  assert.equal(updateBannerLines(failedEn)[0], failedEn.dictionaries.en.pluginUpdateInProgress)
  assert.doesNotMatch(updateBannerLines(failedEn)[0], /[\u4e00-\u9fff]/)
  assert.equal(updateBannerLines(failedEn).length, 2, 'the retryable update offer stays under the error line')
  assert.equal(updateButtonOf(failedEn).props.children, failedEn.dictionaries.en.updateNow)
  assert.equal(updateButtonOf(failedEn).props.disabled, false)
  assert.equal(noticeOf(failedEn), undefined)
  assert.deepEqual(failedEn.pendingTimers(), [])

  const busyZh = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'dsh-busy', error: 'DSH 正在运行任务' }, 409),
  })
  await busyZh.clickButton(busyZh.dictionaries.zh.updateNow)
  assert.equal(updateBannerOf(busyZh).props.role, 'alert')
  assert.equal(updateBannerOf(busyZh).props.className, 'cfr-update cfr-update-error')
  assert.equal(updateBannerLines(busyZh)[0], busyZh.dictionaries.zh.pluginUpdateDshBusy)
  assert.equal(updateButtonOf(busyZh).props.disabled, false, 'the update button stays retryable after an error')
  assert.deepEqual(busyZh.pendingTimers(), [])
  await busyZh.clickButton(busyZh.dictionaries.zh.updateNow)
  assert.equal(busyZh.fetchCalls.filter((call) => call.method === 'POST').length, 2, 'clicking 直接更新 again retries the update')
  assert.equal(updateBannerLines(busyZh)[0], busyZh.dictionaries.zh.pluginUpdateDshBusy)

  const failed502 = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'update-failed', error: '更新插件失败：pnpm error' }, 502),
  })
  await failed502.clickButton(failed502.dictionaries.en.updateNow)
  assert.equal(updateBannerOf(failed502).props.role, 'alert')
  assert.equal(updateBannerLines(failed502)[0], `${failed502.dictionaries.en.pluginUpdateFailed} (HTTP 502)`)
  assert.doesNotMatch(updateBannerLines(failed502)[0], /[\u4e00-\u9fff]/)
  assert.equal(noticeOf(failed502), undefined)
  assert.deepEqual(failed502.pendingTimers(), [])

  const authLost = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, error: 'Unauthorized' }, 401),
  })
  await authLost.clickButton(authLost.dictionaries.zh.updateNow)
  assert.equal(updateBannerOf(authLost).props.role, 'alert')
  assert.equal(updateBannerLines(authLost)[0], authLost.dictionaries.zh.pluginUpdateAuthRequired)
  assert.equal(updateButtonOf(authLost).props.disabled, false)

  const forbidden = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'owner-only', error: 'owner only' }, 403),
  })
  await forbidden.clickButton(forbidden.dictionaries.en.updateNow)
  assert.equal(updateBannerLines(forbidden)[0], forbidden.dictionaries.en.pluginUpdateAuthRequired)
  assert.doesNotMatch(updateBannerLines(forbidden)[0], /[\u4e00-\u9fff]/)

  // An unexpected shape (e.g. an old 202 'reloading' answer) never counts as success.
  for (const scenario of [
    { label: 'legacy 202 reloading', status: 202, body: { ok: true, status: 'reloading', before: '0.13.2', after: '0.13.3' } },
    { label: 'unknown 200 status', status: 200, body: { ok: true, status: 'mystery' } },
  ]) {
    const unexpected = await mountSettings(serverState(), {
      useDictionary: true,
      locale: 'en',
      updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
      postResponse: async () => jsonResponse(scenario.body, scenario.status),
    })
    await unexpected.clickButton(unexpected.dictionaries.en.updateNow)
    assert.equal(updateBannerOf(unexpected).props.role, 'alert', scenario.label)
    assert.equal(updateBannerLines(unexpected)[0], `${unexpected.dictionaries.en.pluginUpdateFailed} (HTTP ${scenario.status})`, scenario.label)
    assert.equal(noticeOf(unexpected), undefined, scenario.label)
    assert.deepEqual(unexpected.pendingTimers(), [], scenario.label)
    assert.equal(updateButtonOf(unexpected).props.disabled, false, `${scenario.label}: the update button is released`)
  }
})

test('an update request that times out shows the timeout alert in the top banner and releases the lock', async () => {
  for (const locale of ['zh', 'en']) {
    const page = await mountSettings(serverState(), {
      useDictionary: true,
      locale,
      updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
      postResponse: (_url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))
      }),
    })
    const dict = page.dictionaries[locale]
    await page.clickButton(dict.updateNow)
    assert.deepEqual(page.pendingTimers().map((timer) => timer.ms), [180000], locale)
    page.advanceClock(180000)
    await page.fireTimer(page.pendingTimers()[0].id)
    assert.equal(updateBannerOf(page).props.role, 'alert', locale)
    assert.equal(updateBannerOf(page).props.className, 'cfr-update cfr-update-error', locale)
    assert.equal(updateBannerLines(page)[0], dict.requestTimeout, locale)
    assert.equal(noticeOf(page), undefined, locale)
    assert.deepEqual(page.pendingTimers(), [], locale)
    assert.equal(updateButtonOf(page).props.disabled, false, `${locale}: the update button is released`)
  }
})

test('leaving the page or unmounting while an update request is in flight clears its timeout and releases the lock', async () => {
  const leaving = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: () => new Promise(() => {}),
  })
  const updateButton = () => findElement(leaving.tree, (node) => node.type === 'button' && node.props?.className === 'cfr-button cfr-update-button')
  updateButton().props.onClick()
  await leaving.settle()
  assert.deepEqual(leaving.pendingTimers().map((timer) => timer.ms), [180000])
  await leaving.setView('summary')
  assert.deepEqual(leaving.pendingTimers(), [], 'leaving the page clears the update timeout')
  await leaving.setView('page')
  assert.equal(updateButton().props.disabled, false, 'leaving the page releases the update lock')
  assert.equal(updateButton().props.children, leaving.dictionaries.zh.updateNow)
  updateButton().props.onClick()
  await leaving.settle()
  assert.equal(leaving.pendingTimers().length, 1)
  leaving.unmount()
  assert.deepEqual(leaving.pendingTimers(), [], 'unmounting clears the update timeout')
})

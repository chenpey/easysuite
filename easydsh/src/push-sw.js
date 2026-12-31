/**
 * Static Service Worker for EasyDSH Web Push (`src/push-sw.js`).
 *
 * Served anonymously from the exact root route `GET/HEAD /sw.js` by the
 * always-on admin plugin, so a registered worker never turns into a 404 while
 * remote access is paused. The script deliberately registers NO `fetch`
 * handler and NO offline cache: a cached navigation would deadlock behind an
 * expired Cloudflare Access session redirect. Push payloads are fully
 * self-contained, so the worker never calls back to the origin.
 *
 * `push` unconditionally shows a notification inside `event.waitUntil`:
 * iOS WebKit revokes push permission for a silent push, and de-duplication is
 * already handled by the server-side idempotency key plus the `Topic` header.
 */

/** Exact root path of the Service Worker script. */
export const SW_PATH = '/sw.js'

/** Version marker embedded in the script for diagnostics. */
export const SW_VERSION = '1'

/** Response headers for every successful `/sw.js` response. */
export const SW_HEADERS = Object.freeze({
  'content-type': 'application/javascript; charset=utf-8',
  'cache-control': 'no-cache, no-store, must-revalidate',
  'service-worker-allowed': '/',
  'x-content-type-options': 'nosniff',
})

/** Inline Service Worker source (no imports, no fetch interception). */
export const SW_SCRIPT = `/* EasyDSH Web Push Service Worker v${SW_VERSION} */
self.addEventListener('install', function () {
  self.skipWaiting()
})

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', function (event) {
  var data = null
  try {
    data = event.data ? event.data.json() : null
  } catch (error) {
    data = null
  }
  var payload = data && typeof data === 'object' ? data : {}
  var title = typeof payload.title === 'string' && payload.title !== '' ? payload.title : 'DSH'
  var body = typeof payload.body === 'string' && payload.body !== '' ? payload.body : 'New DSH notification'
  var tag = typeof payload.tag === 'string' && payload.tag !== '' ? payload.tag : 'ed-notify'
  var notification = {
    body: body,
    tag: tag,
    renotify: false,
    data: {
      url: '/',
      id: typeof payload.id === 'string' ? payload.id : '',
      kind: typeof payload.kind === 'string' ? payload.kind : '',
    },
  }
  event.waitUntil(self.registration.showNotification(title, notification))
})

self.addEventListener('notificationclick', function (event) {
  event.notification.close()
  event.waitUntil((async function () {
    var target = new URL('/', self.location.origin).href
    var windows = []
    try {
      windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    } catch (error) {
      windows = []
    }
    for (var i = 0; i < windows.length; i += 1) {
      var client = windows[i]
      try {
        if (new URL(client.url).origin === self.location.origin && typeof client.focus === 'function') {
          return client.focus()
        }
      } catch (error) {
        // Ignore an unparseable client URL and keep looking.
      }
    }
    return self.clients.openWindow(target)
  })())
})
`

/**
 * HTTP handler for the exact `/sw.js` route (`GET`/`HEAD` only).
 * @param req - Node IncomingMessage.
 * @param res - Node ServerResponse.
 */
export function handleServiceWorkerRequest(req, res) {
  if (res?.headersSent === true || res?.destroyed === true) return
  const method = String(req?.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, {
      allow: 'GET, HEAD',
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end('Method Not Allowed')
    return
  }
  const body = Buffer.from(SW_SCRIPT, 'utf8')
  res.writeHead(200, {
    ...SW_HEADERS,
    'content-length': String(body.length),
  })
  res.end(method === 'HEAD' ? undefined : body)
}

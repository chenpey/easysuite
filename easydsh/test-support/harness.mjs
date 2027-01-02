import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'

export const ownerPeer = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) })

export function createFakeResponse({ emitter = false } = {}) {
  const res = emitter ? new EventEmitter() : {}
  res.headersSent = false
  res.destroyed = false
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers
  }
  res.end = (text) => {
    res.body = text
    res.headersSent = true
  }
  return res
}

export function createJsonRequest(url, { method = 'GET', body, headers = {} } = {}) {
  const text = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  const chunks = text === undefined ? [] : [Buffer.from(text)]
  return {
    url,
    method,
    headers: {
      ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }),
      ...headers,
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

export function baseUiConfig(overrides = {}) {
  return {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: ['you@example.com'],
    clockSkewSeconds: 30,
    ...overrides,
  }
}

export function createFakeCredentials({ refs = {}, records = new Map(), withRecordApi = true, failReadRecord = false } = {}) {
  const refMap = new Map(Object.entries(refs))
  const recordMap = new Map(records)
  const setCalls = []
  const recordWrites = []
  const api = {
    async resolve(ref) {
      const value = refMap.get(ref)
      return value === undefined ? undefined : { value, source: 'file' }
    },
    async describe(ref) {
      const value = refMap.get(ref)
      return value === undefined ? { configured: false, writable: true } : { configured: true, source: 'file', writable: true }
    },
    async set(ref, value) {
      setCalls.push([ref, value])
      refMap.set(ref, value)
    },
    async unset(ref) {
      refMap.delete(ref)
    },
  }
  if (withRecordApi) {
    api.readRecord = async (key) => {
      if (failReadRecord) throw new Error('disk read failed')
      return recordMap.get(key)
    }
    api.modifyRecord = async (key, mutate) => {
      recordWrites.push(key)
      const current = recordMap.get(key)
      const next = await mutate(current)
      if (next === undefined) return current
      recordMap.set(key, next)
      return next
    }
    api.deleteRecord = async (key) => {
      recordMap.delete(key)
    }
  }
  return { api, refs: refMap, records: recordMap, setCalls, recordWrites }
}

export function createFakeClock(start = 1_000_000) {
  let current = start
  let seq = 0
  const timers = new Map()
  return {
    now: () => current,
    setTimeout: (fn, ms) => {
      seq += 1
      timers.set(seq, { fn, at: current + Math.max(0, ms) })
      return seq
    },
    clearTimeout: (id) => { timers.delete(id) },
    async advance(ms) {
      current += ms
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= current).sort((a, b) => a[1].at - b[1].at)
        if (due.length === 0) break
        const [id, timer] = due[0]
        timers.delete(id)
        timer.fn()
        await new Promise((resolve) => setImmediate(resolve))
      }
    },
    pendingDelays: () => [...timers.values()].map((timer) => timer.at - current),
  }
}

export async function startLocalServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const close = async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  return { server, origin, close }
}

/**
 * Zero-dependency Web Push cryptography (`src/push-crypto.js`).
 *
 * Implements RFC 8291 payload encryption (`Content-Encoding: aes128gcm`, single
 * record, `aes128gcm`) and RFC 8292 VAPID (`ES256`, raw `ieee-p1363` signature)
 * using Node's built-in `node:crypto` only. No third-party runtime dependency
 * is introduced: the bundle stays self-contained and deterministic.
 *
 * Trust boundary: subscription keys are validated once by
 * `validateSubscriptionKeys` (called from `push-store.parseSubscribePayload`);
 * the encryption path below trusts normalized buffers and does not repeat
 * shape checks.
 */
import { createCipheriv, createECDH, createHash, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto'

/** Plaintext cap for one push record: 4096 body - 86 header - 1 delimiter - 16 tag. */
export const MAX_PLAINTEXT_BYTES = 3993

/** VAPID JWT lifetime (RFC 8292 allows at most 24h; 12h stays well inside). */
export const VAPID_JWT_TTL_SECONDS = 43_200

/** VAPID token cache refresh interval (Apple allows at most one refresh per hour). */
export const VAPID_JWT_REFRESH_MS = 6 * 60 * 60 * 1000

const CONTENT_ENCODING_INFO = 'Content-Encoding: aes128gcm\0'
const NONCE_INFO = 'Content-Encoding: nonce\0'
const WEB_PUSH_KEY_INFO = 'WebPush: info\0'
const RECORD_SIZE = 4096
const HEADER_BYTES = 86
const VAPID_JWT_HEADER = { typ: 'JWT', alg: 'ES256' }
const P256_SCALAR_BYTES = 32
const P256_POINT_BYTES = 65
const AUTH_SECRET_BYTES = 16
const SALT_BYTES = 16
// Scalar 1 is a valid P-256 private scalar; used only to make Node validate a
// peer public point on the curve without retaining anything.
const VALIDATION_SCALAR = Buffer.from('01'.repeat(P256_SCALAR_BYTES), 'hex')

/** Typed failure with a stable lowercase code for the HTTP boundary. */
export class PushCryptoError extends Error {
  constructor(code, message) {
    super(message ?? code)
    this.name = 'PushCryptoError'
    this.code = code
  }
}

function toBase64Url(buffer) {
  return Buffer.from(buffer).toString('base64url')
}

function decodeBase64Url(value) {
  if (typeof value !== 'string' || value === '' || !/^[A-Za-z0-9_-]+$/u.test(value)) return undefined
  try {
    return Buffer.from(value, 'base64url')
  } catch {
    return undefined
  }
}

function isIpHostname(hostname) {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)) return true
  return hostname.includes(':') || hostname.startsWith('[')
}

function parseVapidPrivateKey(privateKey) {
  const raw = Buffer.isBuffer(privateKey) ? privateKey : decodeBase64Url(privateKey)
  if (raw === undefined || raw.length !== P256_SCALAR_BYTES) {
    throw new PushCryptoError('invalid-vapid-key', 'VAPID private key must be a 32-byte P-256 scalar')
  }
  return raw
}

/**
 * Generate one P-256 VAPID key pair as base64url strings.
 * @returns {{ privateKey: string, publicKey: string }}
 */
export function generateVapidKeyPair() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  // OpenSSL may return a shorter scalar when its leading byte is zero; left-pad
  // to the fixed 32-byte scalar length so the stored base64url value is always 43 chars.
  const rawPrivate = ecdh.getPrivateKey()
  const privateScalar = Buffer.alloc(P256_SCALAR_BYTES)
  rawPrivate.copy(privateScalar, P256_SCALAR_BYTES - rawPrivate.length)
  return {
    privateKey: toBase64Url(privateScalar),
    publicKey: toBase64Url(ecdh.getPublicKey()),
  }
}

/**
 * Derive the 65-byte uncompressed public point from a VAPID private scalar.
 * @param privateKey - base64url (43 chars) or 32-byte Buffer.
 * @returns base64url encoded 65-byte uncompressed point.
 */
export function deriveVapidPublicKey(privateKey) {
  const raw = parseVapidPrivateKey(privateKey)
  const ecdh = createECDH('prime256v1')
  try {
    ecdh.setPrivateKey(raw)
    return toBase64Url(ecdh.getPublicKey())
  } catch {
    throw new PushCryptoError('invalid-vapid-key', 'VAPID private key is not a valid P-256 scalar')
  }
}

/**
 * Single validation implementation for a browser PushSubscription's keys.
 * @param p256dh - base64url 65-byte uncompressed P-256 point (`0x04 || x || y`).
 * @param auth - base64url 16-byte authentication secret.
 * @returns normalized `{ p256dh, auth }` base64url strings.
 */
export function validateSubscriptionKeys(p256dh, auth) {
  const point = decodeBase64Url(p256dh)
  if (point === undefined || point.length !== P256_POINT_BYTES || point[0] !== 0x04) {
    throw new PushCryptoError('invalid-subscription-key', 'p256dh must be a 65-byte uncompressed P-256 point')
  }
  const ecdh = createECDH('prime256v1')
  try {
    ecdh.setPrivateKey(VALIDATION_SCALAR)
    ecdh.computeSecret(point)
  } catch {
    throw new PushCryptoError('invalid-subscription-key', 'p256dh is not a valid P-256 curve point')
  }
  const secret = decodeBase64Url(auth)
  if (secret === undefined || secret.length !== AUTH_SECRET_BYTES) {
    throw new PushCryptoError('invalid-subscription-key', 'auth must be a 16-byte base64url secret')
  }
  return {
    p256dh: toBase64Url(point),
    auth: toBase64Url(secret),
  }
}

/**
 * Encrypt one push message payload with RFC 8291 (`aes128gcm`).
 * @param options.plaintext - UTF-8 string or Buffer (≤ 3993 bytes).
 * @param options.uaPublic - 65-byte uncompressed P-256 point from the subscription.
 * @param options.authSecret - 16-byte subscription authentication secret.
 * @param options.salt - optional 16-byte salt (tests inject the RFC 8291 vector).
 * @param options.privateKey - optional 32-byte ephemeral application-server scalar.
 * @param options.recordSize - `rs` value; defaults to 4096 and must exceed plaintext + 17.
 * @returns Buffer of `86-byte header || ciphertext || 16-byte tag`.
 */
export function encryptWebPushPayload({
  plaintext,
  uaPublic,
  authSecret,
  salt,
  privateKey,
  recordSize = RECORD_SIZE,
}) {
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8')
  if (data.length > MAX_PLAINTEXT_BYTES) {
    throw new PushCryptoError('plaintext-too-large', `plaintext exceeds ${MAX_PLAINTEXT_BYTES} bytes`)
  }
  if (!Number.isInteger(recordSize) || recordSize <= data.length + 17 || recordSize > 0xffffffff) {
    throw new PushCryptoError('invalid-record-size', 'record size must be a uint32 above plaintext length + 17')
  }
  const saltBuffer = salt === undefined ? randomBytes(SALT_BYTES) : Buffer.from(salt)
  if (saltBuffer.length !== SALT_BYTES) {
    throw new PushCryptoError('invalid-salt', 'salt must be 16 bytes')
  }
  const ecdh = createECDH('prime256v1')
  if (privateKey === undefined) ecdh.generateKeys()
  else ecdh.setPrivateKey(Buffer.isBuffer(privateKey) ? privateKey : decodeBase64Url(privateKey))
  const asPublic = ecdh.getPublicKey()
  const ecdhSecret = ecdh.computeSecret(uaPublic)

  const keyInfo = Buffer.concat([
    Buffer.from(WEB_PUSH_KEY_INFO, 'ascii'),
    Buffer.from(uaPublic),
    asPublic,
  ])
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, Buffer.from(authSecret), keyInfo, 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, saltBuffer, Buffer.from(CONTENT_ENCODING_INFO, 'ascii'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, saltBuffer, Buffer.from(NONCE_INFO, 'ascii'), 12))

  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([data, Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag(),
  ])

  const header = Buffer.alloc(HEADER_BYTES)
  saltBuffer.copy(header, 0)
  header.writeUInt32BE(recordSize, 16)
  header.writeUInt8(P256_POINT_BYTES, 20)
  asPublic.copy(header, 21)
  return Buffer.concat([header, ciphertext])
}

function validateVapidSubject(subject) {
  if (typeof subject !== 'string' || !subject.startsWith('https://')) {
    throw new PushCryptoError('invalid-subject', 'VAPID subject must be an https:// URL')
  }
  let url
  try {
    url = new URL(subject)
  } catch {
    throw new PushCryptoError('invalid-subject', 'VAPID subject is not a valid URL')
  }
  const hostname = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== ''
    || (url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== ''
    || hostname === '' || hostname === 'localhost' || hostname.endsWith('.localhost') || isIpHostname(hostname)) {
    throw new PushCryptoError('invalid-subject', 'VAPID subject must be a public https:// hostname')
  }
  return subject
}

function validateVapidOrigin(origin) {
  if (typeof origin !== 'string' || !(origin.startsWith('https://') || origin.startsWith('http://'))) {
    throw new PushCryptoError('invalid-origin', 'VAPID audience must be an origin URL')
  }
  let url
  try {
    url = new URL(origin)
  } catch {
    throw new PushCryptoError('invalid-origin', 'VAPID audience is not a valid origin')
  }
  if (url.origin !== origin) {
    throw new PushCryptoError('invalid-origin', 'VAPID audience must be a bare origin')
  }
  return origin
}

/**
 * Sign one RFC 8292 VAPID JWT and render its `Authorization` header value.
 * @param options.privateKey - base64url 32-byte VAPID private scalar.
 * @param options.publicKey - optional base64url 65-byte public point; derived when absent.
 * @param options.subject - `https://<publicHostname>` (never localhost).
 * @param options.origin - endpoint origin (`aud`).
 * @param options.now - epoch milliseconds; defaults to Date.now().
 * @returns `{ authorization, token, publicKey, expiresAt }`.
 */
export function createVapidAuthorization({ privateKey, publicKey, subject, origin, now = Date.now() }) {
  validateVapidSubject(subject)
  validateVapidOrigin(origin)
  const privateRaw = parseVapidPrivateKey(privateKey)
  const publicKeyValue = publicKey === undefined ? deriveVapidPublicKey(privateRaw) : publicKey
  const publicRaw = decodeBase64Url(publicKeyValue)
  if (publicRaw === undefined || publicRaw.length !== P256_POINT_BYTES || publicRaw[0] !== 0x04) {
    throw new PushCryptoError('invalid-vapid-key', 'VAPID public key must be a 65-byte uncompressed P-256 point')
  }
  const header = toBase64Url(Buffer.from(JSON.stringify(VAPID_JWT_HEADER), 'utf8'))
  const exp = Math.floor(now / 1000) + VAPID_JWT_TTL_SECONDS
  const payload = toBase64Url(Buffer.from(JSON.stringify({ aud: origin, exp, sub: subject }), 'utf8'))
  const signingInput = `${header}.${payload}`
  let key
  try {
    key = createPrivateKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        d: toBase64Url(privateRaw),
        x: toBase64Url(publicRaw.subarray(1, 33)),
        y: toBase64Url(publicRaw.subarray(33, 65)),
      },
      format: 'jwk',
    })
  } catch {
    throw new PushCryptoError('invalid-vapid-key', 'VAPID private key cannot be imported as a P-256 JWK')
  }
  const signature = sign('sha256', Buffer.from(signingInput, 'ascii'), { key, dsaEncoding: 'ieee-p1363' })
  if (signature.length !== 64) throw new PushCryptoError('invalid-vapid-key', 'ES256 signature must be 64 bytes')
  const token = `${signingInput}.${toBase64Url(signature)}`
  return {
    authorization: `vapid t=${token},k=${publicKeyValue}`,
    token,
    publicKey: publicKeyValue,
    expiresAt: exp * 1000,
  }
}

/**
 * Per-(origin, subject, publicKey) VAPID token cache. Tokens are refreshed
 * every six hours (half of the 12-hour `exp`) so Apple's one-refresh-per-hour
 * rule stays satisfied while a long-running host keeps sending.
 */
export class VapidTokenCache {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now
    this.entries = new Map()
  }

  /**
   * Return a cached or freshly signed `Authorization` header value.
   * @param options.privateKey - base64url VAPID private scalar.
   * @param options.subject - `https://<publicHostname>`.
   * @param options.origin - endpoint origin.
   * @param options.publicKey - optional pre-derived public key.
   * @returns `Authorization` header value (`vapid t=...,k=...`).
   */
  get({ privateKey, subject, origin, publicKey }) {
    const pub = publicKey ?? deriveVapidPublicKey(privateKey)
    const cacheKey = `${origin}\n${subject}\n${pub}`
    const current = this.now()
    const cached = this.entries.get(cacheKey)
    if (cached !== undefined && current < cached.refreshAt) return cached.authorization
    const fresh = createVapidAuthorization({ privateKey, publicKey: pub, subject, origin, now: current })
    this.entries.set(cacheKey, {
      authorization: fresh.authorization,
      refreshAt: current + VAPID_JWT_REFRESH_MS,
      expiresAt: fresh.expiresAt,
    })
    return fresh.authorization
  }

  /** Drop cached tokens (one origin after 401/403, or all when omitted). */
  clear(origin) {
    if (origin === undefined) {
      this.entries.clear()
      return
    }
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(`${origin}\n`)) this.entries.delete(key)
    }
  }
}

/** SHA-256 hex helper shared by the notification id/tag derivation. */
export function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

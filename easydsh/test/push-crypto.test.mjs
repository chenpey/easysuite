import test from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import {
  MAX_PLAINTEXT_BYTES,
  PushCryptoError,
  VAPID_JWT_REFRESH_MS,
  VAPID_JWT_TTL_SECONDS,
  VapidTokenCache,
  createVapidAuthorization,
  deriveVapidPublicKey,
  encryptWebPushPayload,
  generateVapidKeyPair,
  validateSubscriptionKeys,
} from '../src/push-crypto.js'

// RFC 8291 Appendix A (section 5 example) vector values, transcribed from the
// RFC original. Hex keeps the bytes unambiguous.
const RFC8291 = {
  asPrivate: 'c9f58f89813e9f8e872e71f42aa64e1757c9254dcc62b72ddc010bb4043ea11c',
  uaPrivate: 'ab5757a70dd4a53e553a6bbf71ffefea2874ec07a6b379e3c48f895a02dc33de',
  authSecret: '05305932a1c7eabe13b6cec9fda48882',
  salt: '0c6bfaadad67958803092d454676f397',
  plaintext: '5768656e20492067726f772075702c20492077616e7420746f20626520612077617465726d656c6f6e',
  body: '0c6bfaadad67958803092d454676f397000010004104fe33f4ab0dea71914db55823f73b54948f41306d920732dbb9a59a53286482200e597a7b7bc260ba1c227998580992e93973002f3012a28ae8f06bbb78e5ec0ff297de5b429bba7153d3a4ae0caa091fd425f3b4b5414add8ab37a19c1bbb05cf5cb5b2a2e0562d558635641ec52812c6c8ff42e95ccb86be7cd',
}
const hex = (value) => Buffer.from(value, 'hex')

function publicPointFromPrivate(privateHex) {
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(hex(privateHex))
  return ecdh.getPublicKey()
}

function decodeJwtPart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

function verifyVapidJwt(token, publicKeyBase64Url) {
  const [headerPart, payloadPart, signaturePart] = token.split('.')
  const publicPoint = Buffer.from(publicKeyBase64Url, 'base64url')
  const key = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: publicPoint.subarray(1, 33).toString('base64url'),
      y: publicPoint.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  })
  const signature = Buffer.from(signaturePart, 'base64url')
  const ok = cryptoVerify('sha256', Buffer.from(`${headerPart}.${payloadPart}`, 'ascii'), { key, dsaEncoding: 'ieee-p1363' }, signature)
  return { ok, header: decodeJwtPart(headerPart), payload: decodeJwtPart(payloadPart), signature }
}

test('RFC 8291 Appendix A: encryptWebPushPayload matches the published bytes exactly', () => {
  const uaPublic = publicPointFromPrivate(RFC8291.uaPrivate)
  const asPublic = publicPointFromPrivate(RFC8291.asPrivate)
  const body = encryptWebPushPayload({
    plaintext: hex(RFC8291.plaintext),
    uaPublic,
    authSecret: hex(RFC8291.authSecret),
    salt: hex(RFC8291.salt),
    privateKey: hex(RFC8291.asPrivate),
  })
  assert.deepEqual(body, hex(RFC8291.body))
  // The 86-byte header carries salt, rs=4096, idlen=65 and the sender public point.
  assert.equal(body.subarray(0, 16).toString('hex'), RFC8291.salt)
  assert.equal(body.readUInt32BE(16), 4096)
  assert.equal(body[20], 65)
  assert.deepEqual(body.subarray(21, 86), asPublic)
  // A random salt/ephemeral key still yields an 86-byte header and a verifiable record length.
  const fresh = encryptWebPushPayload({
    plaintext: 'hello',
    uaPublic,
    authSecret: hex(RFC8291.authSecret),
  })
  assert.equal(fresh.length, 86 + 5 + 1 + 16)
  assert.equal(MAX_PLAINTEXT_BYTES, 3993)
})

test('encryptWebPushPayload rejects oversized plaintext and invalid record sizes', () => {
  const uaPublic = publicPointFromPrivate(RFC8291.uaPrivate)
  const authSecret = hex(RFC8291.authSecret)
  assert.doesNotThrow(() => encryptWebPushPayload({
    plaintext: Buffer.alloc(MAX_PLAINTEXT_BYTES, 0x61),
    uaPublic,
    authSecret,
  }))
  assert.throws(
    () => encryptWebPushPayload({ plaintext: Buffer.alloc(MAX_PLAINTEXT_BYTES + 1, 0x61), uaPublic, authSecret }),
    (error) => error instanceof PushCryptoError && error.code === 'plaintext-too-large',
  )
  assert.throws(
    () => encryptWebPushPayload({ plaintext: 'hello', uaPublic, authSecret, recordSize: 22 }),
    (error) => error instanceof PushCryptoError && error.code === 'invalid-record-size',
  )
})

test('validateSubscriptionKeys accepts only 65-byte P-256 points and 16-byte auth secrets', () => {
  const uaPublic = publicPointFromPrivate(RFC8291.uaPrivate)
  const authSecret = hex(RFC8291.authSecret)
  const valid = validateSubscriptionKeys(uaPublic.toString('base64url'), authSecret.toString('base64url'))
  assert.equal(valid.p256dh, uaPublic.toString('base64url'))
  assert.equal(valid.auth, authSecret.toString('base64url'))

  const offCurve = Buffer.from(uaPublic)
  offCurve[64] ^= 0x01
  const badCases = [
    ['too short', uaPublic.subarray(0, 64).toString('base64url'), authSecret.toString('base64url')],
    ['compressed point', Buffer.concat([Buffer.from([0x02]), uaPublic.subarray(1, 33)]).toString('base64url'), authSecret.toString('base64url')],
    ['not on curve', offCurve.toString('base64url'), authSecret.toString('base64url')],
    ['non-base64url', 'not base64url!', authSecret.toString('base64url')],
    ['empty p256dh', '', authSecret.toString('base64url')],
    ['short auth', uaPublic.toString('base64url'), authSecret.subarray(0, 15).toString('base64url')],
    ['long auth', uaPublic.toString('base64url'), Buffer.alloc(17, 1).toString('base64url')],
    ['empty auth', uaPublic.toString('base64url'), ''],
  ]
  for (const [label, p256dh, auth] of badCases) {
    assert.throws(
      () => validateSubscriptionKeys(p256dh, auth),
      (error) => error instanceof PushCryptoError && error.code === 'invalid-subscription-key',
      label,
    )
  }
})

test('createVapidAuthorization signs an ES256 JWT verifiable with the exported public key', () => {
  const { privateKey, publicKey } = generateVapidKeyPair()
  assert.equal(privateKey.length, 43)
  assert.equal(publicKey.length, 87)
  assert.equal(deriveVapidPublicKey(privateKey), publicKey)
  const now = 1_735_630_800_000
  const auth = createVapidAuthorization({
    privateKey,
    subject: 'https://dsh.example.com',
    origin: 'https://web.push.apple.com',
    now,
  })
  assert.equal(auth.publicKey, publicKey)
  assert.equal(auth.authorization, `vapid t=${auth.token},k=${publicKey}`)
  assert.equal(auth.expiresAt, (Math.floor(now / 1000) + VAPID_JWT_TTL_SECONDS) * 1000)
  const { ok, header, payload, signature } = verifyVapidJwt(auth.token, publicKey)
  assert.equal(ok, true)
  assert.deepEqual(header, { typ: 'JWT', alg: 'ES256' })
  assert.deepEqual(payload, {
    aud: 'https://web.push.apple.com',
    exp: Math.floor(now / 1000) + VAPID_JWT_TTL_SECONDS,
    sub: 'https://dsh.example.com',
  })
  assert.equal(signature.length, 64, 'ES256 signature must be raw r||s (ieee-p1363)')
})

test('VAPID keys keep the fixed 32-byte scalar length even when the leading byte is zero', () => {
  // OpenSSL can return a 31-byte private scalar when its high byte is zero; the
  // stored key must still be a fixed 43-character base64url value.
  const scalar = Buffer.alloc(32, 0x11)
  scalar[0] = 0x00
  const privateKey = scalar.toString('base64url')
  assert.equal(privateKey.length, 43)
  const publicKey = deriveVapidPublicKey(privateKey)
  assert.equal(publicKey.length, 87)
  const auth = createVapidAuthorization({
    privateKey,
    subject: 'https://dsh.example.com',
    origin: 'https://web.push.apple.com',
  })
  assert.equal(auth.publicKey, publicKey)
  for (let index = 0; index < 500; index += 1) {
    const pair = generateVapidKeyPair()
    assert.equal(pair.privateKey.length, 43)
    assert.equal(pair.publicKey.length, 87)
    assert.equal(deriveVapidPublicKey(pair.privateKey), pair.publicKey)
  }
})

test('VapidTokenCache reuses tokens for 6 hours per origin/subject/key and clears per origin', () => {
  const { privateKey } = generateVapidKeyPair()
  let now = 1_735_630_800_000
  const cache = new VapidTokenCache({ now: () => now })
  const first = cache.get({ privateKey, subject: 'https://dsh.example.com', origin: 'https://web.push.apple.com' })
  const second = cache.get({ privateKey, subject: 'https://dsh.example.com', origin: 'https://web.push.apple.com' })
  assert.equal(second, first)
  const otherOrigin = cache.get({ privateKey, subject: 'https://dsh.example.com', origin: 'https://fcm.googleapis.com' })
  assert.notEqual(otherOrigin, first)
  // clear(origin) drops only that origin's entry; the other origin stays cached.
  cache.clear('https://web.push.apple.com')
  const afterClear = cache.get({ privateKey, subject: 'https://dsh.example.com', origin: 'https://web.push.apple.com' })
  assert.notEqual(afterClear, first)
  assert.equal(cache.get({ privateKey, subject: 'https://dsh.example.com', origin: 'https://fcm.googleapis.com' }), otherOrigin)
  now += VAPID_JWT_REFRESH_MS - 1
  assert.equal(cache.get({ privateKey, subject: 'https://dsh.example.com', origin: 'https://web.push.apple.com' }), afterClear)
  now += 1
  const refreshed = cache.get({ privateKey, subject: 'https://dsh.example.com', origin: 'https://web.push.apple.com' })
  assert.notEqual(refreshed, afterClear)
})

test('VAPID signing rejects localhost or non-https subjects, bad origins and malformed keys', () => {
  const { privateKey } = generateVapidKeyPair()
  const base = { privateKey, subject: 'https://dsh.example.com', origin: 'https://web.push.apple.com' }
  const cases = [
    ['localhost subject', { ...base, subject: 'https://localhost' }, 'invalid-subject'],
    ['localhost subdomain', { ...base, subject: 'https://app.localhost' }, 'invalid-subject'],
    ['http subject', { ...base, subject: 'http://dsh.example.com' }, 'invalid-subject'],
    ['IP subject', { ...base, subject: 'https://127.0.0.1' }, 'invalid-subject'],
    ['subject with path', { ...base, subject: 'https://dsh.example.com/path' }, 'invalid-subject'],
    ['subject with query', { ...base, subject: 'https://dsh.example.com?x=1' }, 'invalid-subject'],
    ['origin without scheme', { ...base, origin: 'web.push.apple.com' }, 'invalid-origin'],
    ['origin with path', { ...base, origin: 'https://web.push.apple.com/path' }, 'invalid-origin'],
    ['short private key', { ...base, privateKey: 'AAAA' }, 'invalid-vapid-key'],
    ['non-scalar private key', { ...base, privateKey: Buffer.alloc(32, 0xff).toString('base64url') }, 'invalid-vapid-key'],
  ]
  for (const [label, input, code] of cases) {
    assert.throws(
      () => createVapidAuthorization(input),
      (error) => error instanceof PushCryptoError && error.code === code,
      label,
    )
  }
  assert.throws(
    () => deriveVapidPublicKey('not-a-key'),
    (error) => error instanceof PushCryptoError && error.code === 'invalid-vapid-key',
  )
})

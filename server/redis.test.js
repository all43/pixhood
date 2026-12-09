import { describe, it, expect, vi, beforeEach } from 'vitest'
const redis = require('./redis.js')

const mockSet = vi.fn().mockResolvedValue('OK')
const mockExists = vi.fn().mockResolvedValue(1)
const mockDel = vi.fn().mockResolvedValue(1)

const mockClient = {
  set: mockSet,
  exists: mockExists,
  del: mockDel
}

beforeEach(() => {
  vi.clearAllMocks()
  redis._setClientForTesting(mockClient)
})

// -------------------------------------------------------------------------
// In-memory fake Redis covering the command surface used by the read path.
// -------------------------------------------------------------------------
class FakeMulti {
  constructor (client) { this.client = client; this.ops = [] }
  _q (fn) { this.ops.push(fn); return this }
  geoAdd (...a) { return this._q(() => this.client.geoAdd(...a)) }
  set (...a) { return this._q(() => this.client.set(...a)) }
  persist (...a) { return this._q(() => this.client.persist(...a)) }
  zAdd (...a) { return this._q(() => this.client.zAdd(...a)) }
  zRem (...a) { return this._q(() => this.client.zRem(...a)) }
  hSet (...a) { return this._q(() => this.client.hSet(...a)) }
  hGetAll (...a) { return this._q(() => this.client.hGetAll(...a)) }
  ttl (...a) { return this._q(() => this.client.ttl(...a)) }
  expire (...a) { return this._q(() => this.client.expire(...a)) }
  del (...a) { return this._q(() => this.client.del(...a)) }
  async exec () { const out = []; for (const op of this.ops) out.push(await op()); return out }
}

class FakeRedis {
  constructor () {
    this.strings = new Map() // key -> { value, expireAt|null }
    this.hashes = new Map() // key -> Map(field -> value), plus expiry in hashExp
    this.hashExp = new Map() // key -> expireAt|null
    this.zsets = new Map() // key -> Map(member -> score)
    this.mGetCalls = []
    this.evalCalls = []
  }
  multi () { return new FakeMulti(this) }
  _alive (key) {
    const e = this.strings.get(key)
    if (!e) return false
    if (e.expireAt != null && e.expireAt <= Date.now()) { this.strings.delete(key); return false }
    return true
  }
  async get (key) { return this._alive(key) ? this.strings.get(key).value : null }
  async set (key, value, opts = {}) {
    let expireAt = null
    if (opts.EX != null) expireAt = Date.now() + opts.EX * 1000
    else if (opts.KEEPTTL) expireAt = this.strings.get(key)?.expireAt ?? null
    this.strings.set(key, { value, expireAt })
    return 'OK'
  }
  async persist (key) { const e = this.strings.get(key); if (e) e.expireAt = null; if (this.hashExp.has(key)) this.hashExp.set(key, null); return 1 }
  async del (key) { this.strings.delete(key); this.hashes.delete(key); this.hashExp.delete(key); return 1 }
  async exists (key) { return this._alive(key) || this.hashes.has(key) ? 1 : 0 }
  async mGet (keys) { this.mGetCalls.push(keys); return keys.map(k => (this._alive(k) ? this.strings.get(k).value : null)) }
  async geoAdd (key, { member }) { if (!this.zsets.has(key)) this.zsets.set(key, new Map()); this.zsets.get(key).set(member, 0); return 1 }
  async geoSearch (key) { const z = this.zsets.get(key); return z ? [...z.keys()] : [] }
  async zAdd (key, { score, value }) { if (!this.zsets.has(key)) this.zsets.set(key, new Map()); this.zsets.get(key).set(value, score); return 1 }
  async zRem (key, members) { const z = this.zsets.get(key); if (!z) return 0; const arr = Array.isArray(members) ? members : [members]; let n = 0; for (const m of arr) { if (z.delete(m)) n++ } return n }
  async zRangeByScore (key, min, max, opts) {
    const z = this.zsets.get(key); if (!z) return []
    const lo = min === '-inf' ? -Infinity : Number(min)
    const hi = max === '+inf' ? Infinity : Number(max)
    let out = [...z.entries()].filter(([, s]) => s >= lo && s <= hi).sort((a, b) => a[1] - b[1]).map(([m]) => m)
    if (opts && opts.LIMIT) out = out.slice(opts.LIMIT.offset || 0, (opts.LIMIT.offset || 0) + opts.LIMIT.count)
    return out
  }
  async eval (script, { keys = [], arguments: args = [] } = {}) {
    this.evalCalls.push({ script, keys, args })
    const [gKey, geKey] = keys
    const cutoff = Number(args[0])
    const limit = Number(args[1])
    const expired = await this.zRangeByScore(geKey, '-inf', cutoff, { LIMIT: { offset: 0, count: limit } })
    if (expired.length === 0) return 0
    await this.zRem(gKey, expired)
    await this.zRem(geKey, expired)
    return expired.length
  }
  async hSet (key, field, value) { if (!this.hashes.has(key)) this.hashes.set(key, new Map()); this.hashes.get(key).set(field, value); return 1 }
  async hGetAll (key) { const h = this.hashes.get(key); const out = {}; if (h) for (const [f, v] of h) out[f] = v; return out }
  async hLen (key) { const h = this.hashes.get(key); return h ? h.size : 0 }
  async expire (key, ttl) { if (this.strings.has(key)) this.strings.get(key).expireAt = Date.now() + ttl * 1000; if (this.hashes.has(key)) this.hashExp.set(key, Date.now() + ttl * 1000); return 1 }
  async ttl (key) { if (!this._alive(key)) return -2; const e = this.strings.get(key); return e.expireAt == null ? -1 : Math.ceil((e.expireAt - Date.now()) / 1000) }
}

describe('geo/pixel TTL consistency (ghost sweep)', () => {
  let fake
  beforeEach(() => { fake = new FakeRedis(); redis._setClientForTesting(fake) })

  const px = { id: '1_1', lat: 52.52, lng: 13.405, color: '#ff0000', paintedAt: 't', sessionId: 'sess_x' }
  const bounds = [52.53, 52.51, 13.42, 13.40]

  it('savePixel adds the member to both the geo index and the geoexp expiry set', async () => {
    await redis.savePixel(px, null)
    expect([...fake.zsets.get('pixels:geo').keys()]).toEqual(['1_1'])
    expect(fake.zsets.get('pixels:geoexp').has('1_1')).toBe(true)
    // geoexp score should be ~24h in the future
    const score = fake.zsets.get('pixels:geoexp').get('1_1')
    expect(score).toBeGreaterThan(Date.now())
  })

  it('a live pixel survives the sweep and is returned', async () => {
    await redis.savePixel(px, null)
    const { pixels, staleKeys } = await redis.getPixelsInViewport(...bounds, null)
    expect(pixels).toHaveLength(1)
    expect(pixels[0].id).toBe('1_1')
    expect(staleKeys).toHaveLength(0)
    expect(fake.zsets.get('pixels:geo').has('1_1')).toBe(true)
  })

  it('getPixelsInViewport sweeps expired ghosts without mGet-ing them', async () => {
    await redis.savePixel(px, null)
    // Simulate 24h+ passing: the pixel string key expired and the geoexp score is past the grace window.
    fake.strings.delete('pixel:1_1')
    fake.zsets.get('pixels:geoexp').set('1_1', Date.now() - redis.SWEEP_GRACE_MS - 1000)

    const { pixels } = await redis.getPixelsInViewport(...bounds, null)

    expect(pixels).toHaveLength(0)
    // Ghost removed from both indexes — no accumulation.
    expect(fake.zsets.get('pixels:geo').size).toBe(0)
    expect(fake.zsets.get('pixels:geoexp').size).toBe(0)
    // The ghost was never fetched via mGet (geoSearch returned empty after the sweep).
    expect(fake.mGetCalls.flat()).not.toContain('pixel:1_1')
  })

  it('sweepExpiredGeo respects the grace buffer to avoid premature sweeps', async () => {
    await redis.savePixel(px, null)
    // Only 1s past nominal expiry (inside SWEEP_GRACE_MS) — should not be swept yet.
    fake.zsets.get('pixels:geoexp').set('1_1', Date.now() - 1000)

    const removed = await redis.sweepExpiredGeo(null)
    expect(removed).toBe(0)
    expect(fake.zsets.get('pixels:geo').has('1_1')).toBe(true)
    expect(fake.zsets.get('pixels:geoexp').has('1_1')).toBe(true)
  })

  it('sweepExpiredGeo caps each sweep to the batch limit', async () => {
    const past = Date.now() - redis.SWEEP_GRACE_MS - 10_000
    for (let i = 0; i < 5; i++) {
      const id = `10_${i}`
      await redis.savePixel({ ...px, id }, null)
      fake.strings.delete(`pixel:${id}`)
      fake.zsets.get('pixels:geoexp').set(id, past + i)
    }

    const first = await redis.sweepExpiredGeo(null, { limit: 2 })
    expect(first).toBe(2)
    expect(fake.zsets.get('pixels:geo').size).toBe(3)
    expect(fake.zsets.get('pixels:geoexp').size).toBe(3)

    const second = await redis.sweepExpiredGeo(null, { limit: 2 })
    expect(second).toBe(2)
    expect(fake.zsets.get('pixels:geo').size).toBe(1)

    const third = await redis.sweepExpiredGeo(null, { limit: 2 })
    expect(third).toBe(1)
    expect(fake.zsets.get('pixels:geo').size).toBe(0)
  })

  it('getPixelsInViewport throttles sweeps per space within SWEEP_INTERVAL_MS', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-08T12:00:00Z'))
      await redis.savePixel(px, null)

      await redis.getPixelsInViewport(...bounds, null)
      await redis.getPixelsInViewport(...bounds, null)
      expect(fake.evalCalls).toHaveLength(1)

      // Different space is tracked independently.
      await redis.getPixelsInViewport(...bounds, 'kids')
      expect(fake.evalCalls).toHaveLength(2)

      // Advancing past SWEEP_INTERVAL_MS allows the next sweep on global space.
      vi.advanceTimersByTime(redis.SWEEP_INTERVAL_MS + 1)
      await redis.getPixelsInViewport(...bounds, null)
      expect(fake.evalCalls).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('extendTtlPixels pushes geoexp score out to ~30 days', async () => {
    await redis.savePixel(px, null)
    const before = fake.zsets.get('pixels:geoexp').get('1_1')
    const extended = await redis.extendTtlPixels(['1_1'], null)
    expect(extended).toBe(1)
    const after = fake.zsets.get('pixels:geoexp').get('1_1')
    expect(after).toBeGreaterThan(before + 20 * 86400 * 1000)
  })

  it('erasePixel leaves no ghost behind (removes from geo and geoexp)', async () => {
    await redis.savePixel(px, null)
    await redis.erasePixel('1_1', null)
    expect(fake.zsets.get('pixels:geo').size).toBe(0)
    expect(fake.zsets.get('pixels:geoexp').size).toBe(0)
  })

  it('protected pixels are not tracked in geoexp (never swept)', async () => {
    await redis.savePixel({ ...px, protected: true }, null)
    expect(fake.zsets.get('pixels:geo').has('1_1')).toBe(true)
    expect(fake.zsets.get('pixels:geoexp')?.has('1_1') || false).toBe(false)
  })
})

describe('hasChildren flag', () => {
  let fake
  beforeEach(() => { fake = new FakeRedis(); redis._setClientForTesting(fake) })

  it('savePixel stores hasChildren:false by default', async () => {
    await redis.savePixel({ id: '2_2', lat: 52.5, lng: 13.4, color: '#fff' }, null)
    const stored = JSON.parse(fake.strings.get('pixel:2_2').value)
    expect(stored.hasChildren).toBe(false)
  })

  it('savePixel preserves hasChildren:true when provided', async () => {
    await redis.savePixel({ id: '2_2', lat: 52.5, lng: 13.4, color: '#fff', hasChildren: true }, null)
    const stored = JSON.parse(fake.strings.get('pixel:2_2').value)
    expect(stored.hasChildren).toBe(true)
  })

  it('saveChildPixel marks the parent hasChildren:true', async () => {
    await redis.savePixel({ id: '3_3', lat: 52.5, lng: 13.4, color: '#fff' }, null)
    await redis.saveChildPixel('3_3', '0_0', { id: '0_0', parentId: '3_3', subX: 0, subY: 0, lat: 52.5, lng: 13.4, color: '#0f0' }, null)
    const stored = JSON.parse(fake.strings.get('pixel:3_3').value)
    expect(stored.hasChildren).toBe(true)
  })

  it('reconcileHasChildren clears the flag when the subpixels hash is empty', async () => {
    await redis.savePixel({ id: '4_4', lat: 52.5, lng: 13.4, color: '#fff', hasChildren: true }, null)
    await redis.reconcileHasChildren('4_4', null)
    const stored = JSON.parse(fake.strings.get('pixel:4_4').value)
    expect(stored.hasChildren).toBe(false)
  })

  it('reconcileHasChildren sets the flag when children exist', async () => {
    await redis.savePixel({ id: '5_5', lat: 52.5, lng: 13.4, color: '#fff' }, null)
    await fake.hSet('subpixels:5_5', '0_0', JSON.stringify({ color: '#0f0' }))
    await redis.reconcileHasChildren('5_5', null)
    const stored = JSON.parse(fake.strings.get('pixel:5_5').value)
    expect(stored.hasChildren).toBe(true)
  })
})

describe('redis.js - session blocking and TTL', () => {
  it('blockSession sets blocked key with 300s (5 minutes) TTL', async () => {
    await redis.blockSession('sess_abc123')
    expect(mockSet).toHaveBeenCalledWith('blocked:sess_abc123', '1', { EX: 300 })
  })

  it('isSessionBlocked checks existence of blocked key', async () => {
    const isBlocked = await redis.isSessionBlocked('sess_abc123')
    expect(mockExists).toHaveBeenCalledWith('blocked:sess_abc123')
    expect(isBlocked).toBe(1)
  })

  it('unblockSession deletes blocked key', async () => {
    await redis.unblockSession('sess_abc123')
    expect(mockDel).toHaveBeenCalledWith('blocked:sess_abc123')
  })
})

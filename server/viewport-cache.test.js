import { describe, it, expect } from 'vitest'
const { createViewportCache } = require('./viewport-cache.js')

describe('viewport-cache', () => {
  it('returns cached body on hit and null on miss', () => {
    const cache = createViewportCache({ ttlMs: 3000 })
    const v = cache.version(null)
    expect(cache.get(null, 52.53, 52.51, 13.42, 13.4, 1000)).toBeNull()

    cache.set(null, 52.53, 52.51, 13.42, 13.4, '[{"id":"1_1"}]', v, 1000)
    expect(cache.get(null, 52.53, 52.51, 13.42, 13.4, 2500)).toBe('[{"id":"1_1"}]')
  })

  it('normalizes equivalent numeric bounds to the same cache key', () => {
    const cache = createViewportCache({ ttlMs: 3000 })
    const v = cache.version(null)
    cache.set(null, parseFloat('52.50'), parseFloat('52.400'), parseFloat('13.50'), parseFloat('13.40'), '[]', v, 1000)
    expect(cache.get(null, parseFloat('52.5'), parseFloat('52.4'), parseFloat('13.5'), parseFloat('13.4'), 1500)).toBe('[]')
  })

  it('expires entries once TTL elapses', () => {
    const cache = createViewportCache({ ttlMs: 3000 })
    const v = cache.version(null)
    cache.set(null, 1, 0, 1, 0, '[]', v, 1000)
    expect(cache.get(null, 1, 0, 1, 0, 3999)).toBe('[]')
    expect(cache.get(null, 1, 0, 1, 0, 4000)).toBeNull()
  })

  it('invalidates only the bumped space', () => {
    const cache = createViewportCache({ ttlMs: 3000 })
    cache.set(null, 1, 0, 1, 0, '["global"]', cache.version(null), 1000)
    cache.set('kids', 1, 0, 1, 0, '["kids"]', cache.version('kids'), 1000)

    cache.bump(null)

    expect(cache.get(null, 1, 0, 1, 0, 1500)).toBeNull()
    expect(cache.get('kids', 1, 0, 1, 0, 1500)).toBe('["kids"]')
  })

  it('does not serve stale data if space was mutated while a read was in flight', () => {
    const cache = createViewportCache({ ttlMs: 3000 })
    const capturedVersion = cache.version(null)

    // Mutation happens while Redis read is in flight.
    cache.bump(null)

    // Slow read finishes and writes with its pre-read capturedVersion.
    cache.set(null, 1, 0, 1, 0, '["stale"]', capturedVersion, 1000)
    expect(cache.get(null, 1, 0, 1, 0, 1100)).toBeNull()
  })

  it('caps size at maxEntries without evicting on in-place update', () => {
    const cache = createViewportCache({ ttlMs: 3000, maxEntries: 2 })
    const v = cache.version(null)
    cache.set(null, 1, 0, 1, 0, 'a', v, 1000)
    cache.set(null, 2, 0, 2, 0, 'b', v, 1000)
    // Updating existing key should not evict the other entry.
    cache.set(null, 1, 0, 1, 0, 'a2', v, 1100)
    expect(cache.size).toBe(2)
    expect(cache.get(null, 2, 0, 2, 0, 1200)).toBe('b')

    // Adding a third distinct key evicts the oldest entry.
    cache.set(null, 3, 0, 3, 0, 'c', v, 1200)
    expect(cache.size).toBe(2)
    expect(cache.get(null, 1, 0, 1, 0, 1300)).toBeNull()
    expect(cache.get(null, 3, 0, 3, 0, 1300)).toBe('c')
  })
})

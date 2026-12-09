// In-process short-TTL cache for GET /pixels viewport responses. Absorbs
// repeated/crawler loads of the same area so they don't re-hit Redis. Kept
// correct against live paints via a per-space version counter (bumped on every
// mutation broadcast) plus a few-seconds TTL as a backstop.

const VIEWPORT_CACHE_TTL_MS = 3000
const VIEWPORT_CACHE_MAX = 500

function createViewportCache ({ ttlMs = VIEWPORT_CACHE_TTL_MS, maxEntries = VIEWPORT_CACHE_MAX } = {}) {
  const entries = new Map() // key -> { body, version, expiresAt }
  const spaceVersions = new Map() // space -> version number

  function makeKey (space, n, s, e, w) {
    return `${space || ''}|${n}|${s}|${e}|${w}`
  }

  function version (space) {
    return spaceVersions.get(space || '') || 0
  }

  function bump (space) {
    spaceVersions.set(space || '', version(space) + 1)
  }

  function get (space, n, s, e, w, now = Date.now()) {
    const entry = entries.get(makeKey(space, n, s, e, w))
    if (!entry) return null
    if (entry.expiresAt <= now || entry.version !== version(space)) return null
    return entry.body
  }

  function set (space, n, s, e, w, body, capturedVersion, now = Date.now()) {
    const key = makeKey(space, n, s, e, w)
    if (!entries.has(key) && entries.size >= maxEntries) {
      entries.delete(entries.keys().next().value)
    }
    entries.set(key, { body, version: capturedVersion, expiresAt: now + ttlMs })
  }

  return {
    makeKey,
    version,
    bump,
    get,
    set,
    get size () { return entries.size }
  }
}

module.exports = {
  createViewportCache,
  VIEWPORT_CACHE_TTL_MS,
  VIEWPORT_CACHE_MAX
}

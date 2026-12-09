/**
 * Tiny in-process cache for data that changes rarely (catalog pages, settings).
 * Each server process has its own copy, and it starts empty after a restart.
 */
const store = new Map();

/** Returns the cached value, or undefined when the key is missing or has expired. */
function getCached(key) {
  const entry = store.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    store.delete(key);
    return undefined;
  }
  return entry.value;
}

/** Keeps value under key for ttlSeconds seconds. */
function setCached(key, value, ttlSeconds) {
  store.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
}

function clearCached(key) {
  store.delete(key);
}

module.exports = { getCached, setCached, clearCached };

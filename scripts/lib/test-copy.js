// ONE definition of "this database is the test copy" (PLAN_PLATFORM_RELIABILITY.md,
// phase 3). Every regression and every data script that writes asks it before
// touching a database.
//
// The test copy is a Neon branch of the live database, refreshed before a
// release; its host prefix lives in .env as TEST_DB_HOST_PREFIX (e.g.
// "ep-green-sun-"). A refresh changes that ONE line instead of 37 files, which
// is how it was until 8 Dec 2026.
//
// The live host is refused even if TEST_DB_HOST_PREFIX is mis-set to it, and
// there is no override: a test that boots the app runs the start-up
// migrations, so running one on live once applied a migration before its
// release (memory: server-booting regressions).
export const LIVE_DB_HOST = 'ep-cold-fog-'

export function isTestCopy(url) {
  const u = String(url || '')
  const prefix = String(process.env.TEST_DB_HOST_PREFIX || '').trim()
  return Boolean(u && prefix && prefix !== LIVE_DB_HOST && u.includes(prefix) && !u.includes(LIVE_DB_HOST))
}

export const isLiveDb = (url) => String(url || '').includes(LIVE_DB_HOST)

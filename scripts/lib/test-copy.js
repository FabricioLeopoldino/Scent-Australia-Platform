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

// The test copy's URL, or the script stops. For a script that must never touch
// the live database (eight regressions read PLATFORM_DATABASE_URL until 15 Dec
// 2026; one of them ran an insert-then-rollback on live).
export function testCopyUrl() {
  const url = process.env.SECTORS_DEV_DATABASE_URL
  if (!isTestCopy(url)) {
    console.error('Refusing: SECTORS_DEV_DATABASE_URL is not the test copy (TEST_DB_HOST_PREFIX in .env).')
    process.exit(1)
  }
  return url
}

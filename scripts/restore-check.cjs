// The restore drill (reliability plan, phase 1): load a backup made by
// backup-db.cjs into the TEST COPY — never anywhere else — time it, and check it
// against the counts saved with the backup.
//   node scripts/restore-check.cjs "E:\SA-Platform-Backups\platform-db-2026-12-08_1130.dump"
// The test copy is replaced by the backup's data (which also makes it current).
require('dotenv').config({ quiet: true })
const fs = require('fs')
const { execFileSync } = require('child_process')
const { Client } = require('pg')
const { tool, directConnection } = require('./lib/pg-tools.cjs')
const { isTestCopy } = require('./lib/test-copy.js')

const file = process.argv[2]
const url = process.env.SECTORS_DEV_DATABASE_URL || ''
if (!isTestCopy(url)) { console.error('Refusing: a restore only ever goes into the test copy (TEST_DB_HOST_PREFIX in .env).'); process.exit(2) }
if (!file || !fs.existsSync(file) || !fs.existsSync(file.replace(/\.dump$/, '.json'))) {
  console.error('Usage: node scripts/restore-check.cjs <backup .dump> (its .json must sit beside it)'); process.exit(2)
}
const expected = JSON.parse(fs.readFileSync(file.replace(/\.dump$/, '.json'), 'utf8'))

;(async () => {
  const t0 = Date.now()
  const { dsn, env } = directConnection(url)
  // The four schemas are dropped first, then rebuilt from the copy.
  const c = new Client({ connectionString: url.replace(/[?&]channel_binding=require/, ''), ssl: { rejectUnauthorized: true } })
  await c.connect()
  for (const s of ['sa', 'sm', 'platform']) await c.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`)
  await c.query(`DROP SCHEMA IF EXISTS public CASCADE`) // the copy recreates it
  await c.end()
  execFileSync(tool('pg_restore'), ['--no-owner', '--no-privileges', '--exit-on-error', `--dbname=${dsn}`, file],
    { env, stdio: ['ignore', 'inherit', 'inherit'] })
  const seconds = ((Date.now() - t0) / 1000).toFixed(0)

  const d = new Client({ connectionString: url.replace(/[?&]channel_binding=require/, ''), ssl: { rejectUnauthorized: true } })
  await d.connect()
  // A copy carries no planner statistics; without them some queries take minutes
  // instead of milliseconds (found in the first drill, 8 Dec 2026). Part of a restore.
  await d.query('ANALYZE')
  let bad = 0
  for (const [t, n] of Object.entries(expected.tables)) {
    if ((expected.changed_during_copy || []).includes(t)) continue
    const [s, name] = t.split('.')
    const got = Number((await d.query(`SELECT count(*) n FROM "${s}"."${name}"`)).rows[0].n)
    if (got !== n) { bad++; console.log(`  DIFFERS  ${t}: copy said ${n}, restored ${got}`) }
  }
  const CHECKS = {
    oil_ml_total: `SELECT round(sum("currentStock")::numeric, 2)::text v FROM sa.products WHERE category = 'OILS'`,
    sm_stock_total: `SELECT round(sum(current_stock)::numeric, 2)::text v FROM sm.products`,
    last_sa_movement: `SELECT max(created_at)::text v FROM sa.transactions`,
  }
  for (const [k, sql] of Object.entries(CHECKS)) {
    const got = (await d.query(sql)).rows[0].v
    if (got !== expected.totals[k]) { bad++; console.log(`  DIFFERS  ${k}: copy said ${expected.totals[k]}, restored ${got}`) }
    else console.log(`  same     ${k}: ${got}`)
  }
  const trg = (await d.query(`SELECT count(*)::int n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace s ON s.oid = c.relnamespace
                               WHERE NOT t.tgisinternal AND s.nspname IN ('sa','sm','platform')`)).rows[0].n
  console.log(`  triggers restored: ${trg}`)
  await d.end()
  console.log(`\nRestore took ${seconds} s. ${Object.keys(expected.tables).length} tables checked: ${bad ? `❌ ${bad} DIFFER` : '✅ all match the copy'}.`)
  process.exitCode = bad ? 1 : 0
})().catch((e) => { console.error('RESTORE FAILED:', String(e.message).split('\n')[0].replace(/--dbname=\S+/g, '--dbname=<test copy>')); process.exitCode = 1 })

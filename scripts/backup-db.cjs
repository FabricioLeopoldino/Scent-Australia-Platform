// A full copy of the platform database, kept outside Neon (reliability plan, phase 1).
// Read-only on the database. Writes two files in the chosen folder:
//   platform-db-<date>_<time>.dump   everything: tables, data, functions, triggers
//   platform-db-<date>_<time>.json   row counts and key totals, to check a restore against
//
//   node scripts/backup-db.cjs --production --to E:\      live database → pendrive E:
//   node scripts/backup-db.cjs --to E:\                   the test copy (to try it out)
// Without --to it writes to Documents\SA-Platform-Backups.
require('dotenv').config({ quiet: true })
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { Client } = require('pg')
const { tool, directConnection } = require('./lib/pg-tools.cjs')
const { isTestCopy, isLiveDb } = require('./lib/test-copy.js')

const LIVE = process.argv.includes('--production')
const url = (LIVE ? process.env.PLATFORM_DATABASE_URL : process.env.SECTORS_DEV_DATABASE_URL) || ''
if (LIVE ? !isLiveDb(url) : !isTestCopy(url)) { console.error('Refusing: the database URL is not the expected one.'); process.exit(2) }
const toArg = process.argv.indexOf('--to')
const dir = path.join(toArg > -1 ? process.argv[toArg + 1] : path.join(os.homedir(), 'Documents'), 'SA-Platform-Backups')

// What a restore must reproduce: one count per table, plus totals that would
// show a silent loss (oil stock, MUSE stock, the ledgers).
const CHECKS = {
  oil_ml_total: `SELECT round(sum("currentStock")::numeric, 2)::text v FROM sa.products WHERE category = 'OILS'`,
  sa_transactions: `SELECT count(*)::text v FROM sa.transactions`,
  sm_transactions: `SELECT count(*)::text v FROM sm.transactions`,
  sm_stock_total: `SELECT round(sum(current_stock)::numeric, 2)::text v FROM sm.products`,
  last_sa_movement: `SELECT max(created_at)::text v FROM sa.transactions`,
  production_orders: `SELECT count(*)::text v FROM sm.production_orders`,
}
async function snapshot(connectionString) {
  const c = new Client({ connectionString: connectionString.replace(/[?&]channel_binding=require/, ''), ssl: { rejectUnauthorized: true } })
  await c.connect()
  try {
    const tables = (await c.query(`SELECT table_schema || '.' || table_name t FROM information_schema.tables
                                    WHERE table_schema IN ('sa','sm','platform','public') AND table_type = 'BASE TABLE' ORDER BY 1`)).rows.map((r) => r.t)
    const counts = {}
    for (const t of tables) {
      const [s, n] = t.split('.')
      counts[t] = Number((await c.query(`SELECT count(*) n FROM "${s}"."${n}"`)).rows[0].n)
    }
    const totals = {}
    for (const [k, sql] of Object.entries(CHECKS)) totals[k] = (await c.query(sql)).rows[0].v
    return { tables: counts, totals }
  } finally { await c.end() }
}

;(async () => {
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'Australia/Melbourne' }).replace(' ', '_').replace(/:/g, '').slice(0, 15)
  const base = path.join(dir, `platform-db-${LIVE ? '' : 'TESTCOPY-'}${stamp}`)
  console.log(`${LIVE ? 'LIVE' : 'TEST COPY'} → ${base}.dump`)
  const t0 = Date.now()
  const before = await snapshot(url)
  const { dsn, env } = directConnection(url)
  execFileSync(tool('pg_dump'), ['--format=custom', '--no-owner', '--no-privileges', '--schema=sa', '--schema=sm', '--schema=platform', '--schema=public',
    `--file=${base}.dump`, `--dbname=${dsn}`], { env, stdio: ['ignore', 'inherit', 'inherit'] })
  const after = await snapshot(url)
  // Something written while the copy was taken would make the check list disagree
  // with the copy; said instead of hidden.
  const moved = Object.keys(after.tables).filter((t) => after.tables[t] !== before.tables[t])
  fs.writeFileSync(`${base}.json`, JSON.stringify({ taken_at: new Date().toISOString(), live: LIVE, ...after, changed_during_copy: moved }, null, 1))
  const mb = (fs.statSync(`${base}.dump`).size / 1048576).toFixed(1)
  console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${mb} MB, ${Object.keys(after.tables).length} tables.`)
  if (moved.length) console.log(`Note: ${moved.length} table(s) changed while copying (${moved.slice(0, 5).join(', ')}); the copy is still whole, the check list is from just after it.`)
})().catch((e) => { console.error('BACKUP FAILED:', String(e.message).split('\n')[0].replace(/--dbname=\S+/g, '--dbname=<database>')); process.exitCode = 1 })

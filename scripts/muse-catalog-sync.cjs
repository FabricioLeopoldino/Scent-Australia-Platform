// First full read of the MUSE store into the platform (PRD_MUSE_SHOPIFY_CATALOG.md).
// After it, the products/* webhooks and the dashboard's "Check the MUSE store now"
// keep it current. Reads the store; never writes to it.
//   node scripts/muse-catalog-sync.cjs                        # dry run, test copy
//   node scripts/muse-catalog-sync.cjs --production           # dry run, live
//   node scripts/muse-catalog-sync.cjs --production --apply   # writes, live (one transaction)
require('dotenv').config({ quiet: true })
const LIVE = process.argv.includes('--production')
const APPLY = process.argv.includes('--apply')
const url = (LIVE ? process.env.PLATFORM_DATABASE_URL : process.env.SECTORS_DEV_DATABASE_URL) || ''
const { isTestCopy, isLiveDb } = require('./lib/test-copy.js')
if (!(LIVE ? isLiveDb(url) : isTestCopy(url))) { console.error('Refusing: the database URL is not the expected one.'); process.exit(2) }
process.env.PLATFORM_DATABASE_URL = url
// The local .env names the store MUSE_SHOPIFY_*; the server reads SM_SHOPIFY_*.
process.env.SM_SHOPIFY_SHOP_DOMAIN ||= process.env.MUSE_SHOPIFY_SHOP_DOMAIN
process.env.SM_SHOPIFY_ACCESS_TOKEN ||= process.env.MUSE_SHOPIFY_ACCESS_TOKEN
const { pool, query } = require('../server/sm/db')
const { syncAll } = require('../server/sm/services/muse-catalog-sync')

;(async () => {
  console.log(`${LIVE ? 'LIVE' : 'TEST COPY'} — ${APPLY ? 'APPLYING' : 'DRY RUN, nothing is written'}\n`)
  const tables = (await query(`SELECT count(*)::int n FROM information_schema.tables WHERE table_schema = 'sm' AND table_name IN ('muse_format_map','muse_shopify_pending')`)).rows[0].n
  if (tables !== 2) throw new Error('the release that creates the catalogue tables is not deployed on this database yet')
  const r = await syncAll({ dryRun: !APPLY })
  const fields = {}
  for (const u of r.updated) for (const k of Object.keys(u.changes)) fields[k] = (fields[k] || 0) + 1
  console.log(`${r.products} store products read`)
  console.log(`  unchanged: ${r.unchanged} variants`)
  console.log(`  updated:   ${r.updated.length} (${Object.entries(fields).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'})`)
  for (const u of r.updated) console.log(`     ${u.sku}  ${Object.entries(u.changes).map(([k, c]) => `${k}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`).join('; ')}`)
  console.log(`  created:   ${r.created.length}`)
  for (const c of r.created) console.log(`     ${c.sku}  ${c.name}  ${c.oil ? 'oil ' + c.oil : 'NO OIL — link it on the dashboard'}`)
  console.log(`  archived (no longer on the store): ${r.archived.length}`)
  for (const a of r.archived) console.log(`     ${a.sku || ''}  ${a.name}`)
  console.log(`  to look at on the dashboard: ${r.issues.length}`)
  for (const i of r.issues) console.log(`     ${i.sku || ''}  ${i.title}: ${i.reason}`)
  console.log(APPLY ? '\nCommitted.' : '\nDRY RUN: nothing changed. Run again with --apply.')
})().catch((e) => { console.error('STOPPED, nothing changed:', e.message); process.exitCode = 1 }).finally(() => pool.end())

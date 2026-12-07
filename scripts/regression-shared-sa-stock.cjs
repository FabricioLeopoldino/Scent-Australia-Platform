// Regression: a MUSE material whose stock is SA's (ethanol; owner, 8 Dec 2026).
// On the TEST COPY, in one transaction, ROLLED BACK.
//   node scripts/regression-shared-sa-stock.cjs
require('dotenv').config({ quiet: true })
const assert = require('node:assert/strict')
const { isTestCopy } = require('./lib/test-copy.js')
const url = process.env.SECTORS_DEV_DATABASE_URL || ''
if (!isTestCopy(url)) { console.error('Refusing: SECTORS_DEV_DATABASE_URL is not the test copy (TEST_DB_HOST_PREFIX in .env).'); process.exit(2) }
process.env.PLATFORM_DATABASE_URL = url
const fs = require('fs')
const { pool } = require('../server/sm/db')
const { adjustProductStock } = require('../server/sm/services/stock-service')

;(async () => {
  let pass = 0
  const ok = (cond, msg) => { assert.ok(cond, msg); pass++; console.log(`  ✓ ${msg}`) }
  const c = await pool.connect()
  const tq = (t, p) => c.query(t, p)
  try {
    await tq('BEGIN')
    // The release's migration (column + trigger), as server/sm/db.js runs it.
    const dbjs = fs.readFileSync(require.resolve('../server/sm/db.js'), 'utf8')
    const start = dbjs.indexOf('// Stock shared with SA')
    for (const m of dbjs.slice(start, dbjs.indexOf('// Indexes for new tables', start)).matchAll(/await query\(`([\s\S]*?)`\)/g)) await tq(m[1])

    const sa = (await tq(`SELECT id, "currentStock"::float s FROM sa.products WHERE "productCode" = 'SA_RM_00019'`)).rows[0]
    const sm = (await tq(`SELECT id FROM products WHERE product_code = 'RAW_00001'`)).rows[0]
    await tq(`UPDATE products SET sa_product_id = $1 WHERE id = $2`, [sa.id, sm.id])
    const saStock = async () => (await tq(`SELECT "currentStock"::float s FROM sa.products WHERE id = $1`, [sa.id])).rows[0].s
    const smStock = async () => (await tq(`SELECT current_stock::float s FROM products WHERE id = $1`, [sm.id])).rows[0].s

    console.log('1. A MUSE sale takes ethanol from SA\'s stock')
    await adjustProductStock(sm.id, -150, 'shopify_sale', 'Regression #TEST — fulfilled', null, null, null, tq, { allowNegative: true })
    ok(await saStock() === sa.s - 150, `SA balance ${sa.s} → ${sa.s - 150}`)
    ok(await smStock() === sa.s - 150, 'MUSE shows the same balance')
    const line = (await tq(`SELECT type, reason, quantity::float q, balance_after::float b, notes FROM sa.transactions WHERE product_id = $1 ORDER BY id DESC LIMIT 1`, [sa.id])).rows[0]
    ok(line.type === 'remove' && line.reason === 'production' && line.q === 150 && line.b === sa.s - 150 && /^MUSE shopify_sale/.test(line.notes), 'SA ledger: remove, used in production, 150, with the MUSE note')
    ok((await tq(`SHOW search_path`)).rows[0].search_path.startsWith('sm'), 'search path back to sm afterwards')

    console.log('2. SA moving it shows on the MUSE side')
    await tq(`SET LOCAL search_path TO sa, public`)
    await tq(`UPDATE sa.products SET "currentStock" = 700000 WHERE id = $1`, [sa.id])
    await tq(`SET LOCAL search_path TO sm, public`)
    ok(await smStock() === 700000, 'MUSE mirror follows an SA change (trigger)')

    console.log('3. The no-negative rule still holds for manual removals')
    await assert.rejects(adjustProductStock(sm.id, -800000, 'remove', 'too much', null, null, null, tq), /Insufficient stock/)
    pass++; console.log('  ✓ a removal beyond the shared stock is refused')
    ok(await saStock() === 700000, 'and nothing moved')

    console.log('4. An unlinked material is untouched by any of this')
    const other = (await tq(`SELECT id, current_stock::float s FROM products WHERE product_code = 'COMP_00006'`)).rows[0]
    await adjustProductStock(other.id, -1, 'remove', 'regression', null, null, null, tq, { allowNegative: true })
    ok((await tq(`SELECT current_stock::float s FROM products WHERE id = $1`, [other.id])).rows[0].s === other.s - 1 && await saStock() === 700000, 'own stock moves, SA does not')

    console.log(`\nALL ${pass} CHECKS PASS`)
  } finally {
    await tq('ROLLBACK'); c.release(); await pool.end()
    console.log('Rolled back — the test copy is unchanged.')
  }
})().catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1 })

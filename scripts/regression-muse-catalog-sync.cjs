// Regression: the MUSE catalogue from Shopify (PRD_MUSE_SHOPIFY_CATALOG.md).
// Feeds made-up store products to syncProduct on the TEST COPY, checks every
// rule, and ROLLS BACK. Touches no store: products are passed in, not fetched.
//   node scripts/regression-muse-catalog-sync.cjs
require('dotenv').config({ quiet: true })
const assert = require('node:assert/strict')
const url = process.env.SECTORS_DEV_DATABASE_URL || ''
const { isTestCopy } = require('./lib/test-copy.js')
if (!isTestCopy(url)) { console.error('Refusing: SECTORS_DEV_DATABASE_URL is not the test copy (TEST_DB_HOST_PREFIX in .env).'); process.exit(2) }
process.env.PLATFORM_DATABASE_URL = url
const { pool } = require('../server/sm/db')
const sync = require('../server/sm/services/muse-catalog-sync')

const gid = (t, n) => `gid://shopify/${t}/${n}`
const variant = (n, sku, title, format, extra = {}) => ({ id: gid('ProductVariant', n), sku, title, barcode: null, price: '10.00',
  selectedOptions: format ? [{ name: 'Format', value: format }] : [], ...extra })
const product = (n, title, collection, variants, extra = {}) => ({ id: gid('Product', n), title, status: 'ACTIVE', productType: '',
  collections: { nodes: collection ? [{ title: collection }] : [] }, variants: { nodes: variants }, ...extra })

;(async () => {
  const c = await pool.connect()
  const tq = (t, p) => c.query(t, p)
  let pass = 0
  const ok = (cond, msg) => { assert.ok(cond, msg); pass++; console.log(`  ✓ ${msg}`) }
  try {
    await tq('BEGIN')
    const fs = require('fs')
    const dbjs = fs.readFileSync(require.resolve('../server/sm/db.js'), 'utf8')
    const start = dbjs.indexOf('// MUSE catalogue from Shopify')
    // Only the catalogue block: the next one (stock shared with SA) ALTERs products, and
// that lock inside this transaction would block syncAll's own connection in step 10.
for (const m of dbjs.slice(start, dbjs.indexOf('// Stock shared with SA', start)).matchAll(/await query\(`([\s\S]*?)`\)/g)) await tq(m[1])
    const pend = async (pid) => (await tq(`SELECT reason, sku FROM muse_shopify_pending WHERE shopify_product_id = $1`, [pid])).rows
    const prod = async (sku) => (await tq(`SELECT * FROM products WHERE sku = $1`, [sku])).rows[0]

    console.log('1. A new Library fragrance: created without oil, waits for its link')
    const lib = product(9000001, 'Regression Rose', 'The Library', [
      variant(9100001, 'Muse_RD99991', 'Reed Diffuser', 'Reed Diffuser'), variant(9100002, 'Muse_TS99991', 'Travel Spray', 'Travel Spray')])
    let r = await sync.syncProduct(tq, lib)
    ok(r.created.length === 2 && r.created.every((x) => !x.oil), 'two products created, no oil guessed')
    const rd = await prod('Muse_RD99991')
    ok(rd.business_unit === 'library' && rd.name === 'Reed Diffuser 200ml — Regression Rose' && Number(rd.price) === 10, 'unit, name and price from Shopify')
    ok(rd.product_code === 'RD200-FRAG_99991' && String(rd.shopify_variant_id) === '9100001', 'code and Shopify ids recorded')
    ok((await pend(lib.id)).filter((x) => x.reason === 'Link the fragrance').length === 2, 'both wait on the panel')

    console.log('2. Link the fragrance')
    const oil = (await tq(`SELECT id FROM sa.products WHERE category = 'OILS' AND COALESCE(status,'active') = 'active' AND COALESCE(exclusivity,'') IN ('', 'SHARED', 'MUSE') ORDER BY id LIMIT 1`)).rows[0].id
    // A retired MUSE registration (muse-oil-cleanup) must come back when a unit sells the oil again.
    await tq(`UPDATE sa.fragrance_registrations SET active = false WHERE product_id = $1 AND company = 'MUSE'`, [oil])
    await sync.linkFragrance(tq, { shopifyProductId: lib.id, oilId: oil, userId: null })
    const back = (await tq(`SELECT active FROM sa.fragrance_registrations WHERE product_id = $1 AND company = 'MUSE'`, [oil])).rows[0]
    ok(back.active === true, 'a retired MUSE registration is reactivated')
    ok((await prod('Muse_TS99991')).oil_id === oil, 'oil set on every format of the product')
    ok((await pend(lib.id)).length === 0, 'panel cleared')
    ok((await tq(`SELECT used_by FROM sa.fragrance_registrations WHERE product_id = $1 AND company = 'MUSE'`, [oil])).rows[0].used_by.includes('MUSE_LIBRARY'), 'oil registered for MUSE, The Library')

    console.log('3. A new format on that fragrance inherits the oil')
    lib.variants.nodes.push(variant(9100003, 'Muse_RS99991', 'Room Spray', 'Room Spray'))
    r = await sync.syncProduct(tq, lib)
    ok(r.created.length === 1 && r.created[0].oil === oil, 'Room Spray created with the sibling\'s oil')

    console.log('4. An unknown format waits; linking it creates the product')
    lib.variants.nodes.push(variant(9100004, 'Muse_CA99991', 'Candle 500g', 'Candle 500g'))
    r = await sync.syncProduct(tq, lib)
    ok(!(await prod('Muse_CA99991')) && (await pend(lib.id)).some((x) => x.reason.startsWith('Format "Candle 500g"')), 'not created, shown with its reason')
    const master = (await tq(`SELECT id FROM products WHERE product_code = 'RD200' AND is_master`)).rows[0].id
    await sync.linkFormat(tq, { collection: 'library', formatName: 'Candle 500g', masterId: master, userId: null })
    r = await sync.syncProduct(tq, lib)
    ok(r.created.length === 1 && (await prod('Muse_CA99991')).master_product_id === master, 'created on the linked format, remembered')

    console.log('5. Shopify wins on name, price, barcode; never on oil')
    lib.title = 'Regression Rose Renamed'; lib.variants.nodes[0].price = '55.00'; lib.variants.nodes[0].barcode = '9300000000001'
    r = await sync.syncProduct(tq, lib)
    const rd2 = await prod('Muse_RD99991')
    ok(rd2.name.endsWith('Regression Rose Renamed') && Number(rd2.price) === 55 && rd2.barcode === '9300000000001' && rd2.oil_id === oil, 'updated, oil kept')
    ok((await tq(`SELECT 1 FROM audit_log WHERE action = 'muse_shopify_product_updated' AND entity_id = $1`, [rd2.id])).rows.length === 1, 'change audited')

    console.log('6. A MUSE-looking barcode that is not the SKU is a typo, not copied')
    lib.variants.nodes[1].barcode = 'Muse_RS99991'
    await sync.syncProduct(tq, lib)
    ok((await prod('Muse_TS99991')).barcode !== 'Muse_RS99991' && (await pend(lib.id)).some((x) => /Barcode on the store/.test(x.reason)), 'kept, shown on the panel')
    lib.variants.nodes[1].barcode = null

    console.log('7. The Atelier takes its oil from the Library number')
    // An ACTIVE Library product: an archived one gives no oil, by design (found 8 Dec when
    // a restored copy returned rows in another order and #57 "Happy", archived, came first).
    const n = (await tq(`SELECT substring(sku from 8)::int n FROM products WHERE business_unit = 'library' AND sku ~ '^Muse_RS[0-9]{5}$' AND oil_id IS NOT NULL AND NOT COALESCE(archived,false)
                          AND NOT EXISTS (SELECT 1 FROM products a WHERE a.sku = 'MUSE-ATL-RS-' || substring(products.sku from 8)) LIMIT 1`)).rows[0].n
    const pad = String(n).padStart(5, '0')
    const libOil = (await prod(`Muse_RS${pad}`)).oil_id
    const atl = product(9000002, 'Room Spray', 'The Atelier', [variant(9100010, `MUSE-ATL-RS-${pad}`, 'Some Fragrance', null)])
    r = await sync.syncProduct(tq, atl)
    ok(r.created.length === 1 && (await prod(`MUSE-ATL-RS-${pad}`)).oil_id === libOil, `MUSE-ATL-RS-${pad} on Muse_RS${pad}'s oil, no link needed`)

    console.log('8. Wrong shapes are not imported')
    r = await sync.syncProduct(tq, product(9000003, 'Bundle', 'Bundles', [variant(9100020, 'MUSE-LIB-BUNDLE-X', 'Default Title', null)]))
    ok(r.ignored && !(await prod('MUSE-LIB-BUNDLE-X')), 'other collections ignored')
    r = await sync.syncProduct(tq, product(9000004, 'Both', 'The Archive', [variant(9100030, 'MUSE-ARC-ZZ-RD', 'Reed Diffuser', 'Reed Diffuser')], { productType: 'The Library' }))
    ok(r.issues.length === 1 && !(await prod('MUSE-ARC-ZZ-RD')), 'type disagreeing with collection: not imported')
    r = await sync.syncProduct(tq, product(9000005, 'No sku', 'The Archive', [variant(9100040, '', 'Reed Diffuser', 'Reed Diffuser')]))
    ok(r.issues[0].reason === 'no SKU', 'no SKU: shown, nothing created')
    r = await sync.syncProduct(tq, product(9000006, 'Thief', 'The Library', [variant(9100099, 'Muse_RD99991', 'Reed Diffuser', 'Reed Diffuser')]))
    ok(r.issues[0].reason === 'duplicate SKU' && String((await prod('Muse_RD99991')).shopify_variant_id) === '9100001', 'a SKU claimed by a second store product is not taken over')

    console.log('9. Archived on the store → archived here, history kept')
    lib.status = 'ARCHIVED'
    await sync.syncProduct(tq, lib)
    ok((await prod('Muse_RD99991')).archived === true, 'archived, not deleted')

    console.log('9b. Paper samples are not stock; a draft without SKU is not a problem yet')
    ok(sync.isIgnoredProduct('gid://shopify/Product/9534096212181') && sync.isIgnoredProduct(9534096212181) && !sync.isIgnoredProduct(123), 'samples product recognised by id, gid or number')
    r = await sync.syncProduct(tq, product(9534096212181, 'Fragrance samples', 'The Library', [variant(9100050, 'Muse_TS00001', '5 Sample', null)]))
    ok(r.ignored && r.issues.length === 0, 'samples ignored, no duplicate-SKU warning')
    r = await sync.syncProduct(tq, product(9000007, 'Room Spray (Copy)', 'The Atelier', [variant(9100060, '', 'Default Title', null)], { status: 'DRAFT' }))
    ok(r.issues.length === 0 && (await pend(gid('Product', 9000007))).length === 0, 'draft with no SKU: no warning')

    console.log('10. Day zero: a store read that comes back empty archives nothing')
    const empty = await sync.syncAll({ dryRun: true, products: [] })
    ok(empty.archived.length === 0 && empty.issues.some((i) => /too many to archive/.test(i.reason)), 'guard holds, nothing archived')

    console.log(`\nALL ${pass} CHECKS PASS`)
  } finally {
    await tq('ROLLBACK'); c.release(); await pool.end()
    console.log('Rolled back — the test copy is unchanged.')
  }
})().catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1 })

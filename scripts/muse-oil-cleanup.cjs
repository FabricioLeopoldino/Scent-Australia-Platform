// MUSE oils, put straight (owner, 18 Dec 2026): what each MUSE unit really
// uses is what its catalogue sells — the catalogue is the MUSE store, synced
// in (PRD_MUSE_SHOPIFY_CATALOG.md). Three fixes, in one transaction:
//   1. The Archive's From the Bookcase and Morning Air sell MUSE's own oils
//      (FIA261600 Pepperwood, FIA261654 Desert Flowers — "Exclusive to MUSE",
//      possibly a different scent), not SA's. Their variants are re-pointed,
//      in place (SKU, stock and history untouched), once those oils exist.
//   2. A MUSE registration's "used by" becomes the units that sell the oil,
//      plus any unit still holding stock of it. With none, and no MUSE stock,
//      the MUSE registration is retired (kept, inactive).
//   3. An oil exclusive to MUSE loses its SA registration when SA holds none.
// Every change has its audit row. Never writes to Shopify.
//   node scripts/muse-oil-cleanup.cjs                        # dry run, test copy
//   node scripts/muse-oil-cleanup.cjs --apply                # writes, test copy
//   node scripts/muse-oil-cleanup.cjs --production           # dry run, live
//   node scripts/muse-oil-cleanup.cjs --production --apply   # writes, live
require('dotenv').config({ quiet: true })
const LIVE = process.argv.includes('--production')
const APPLY = process.argv.includes('--apply')
const url = (LIVE ? process.env.PLATFORM_DATABASE_URL : process.env.SECTORS_DEV_DATABASE_URL) || ''
const { isTestCopy, isLiveDb } = require('./lib/test-copy.js')
if (!(LIVE ? isLiveDb(url) : isTestCopy(url))) { console.error('Refusing: the database URL is not the expected one.'); process.exit(2) }
process.env.PLATFORM_DATABASE_URL = url
const { pool } = require('../server/sm/db')

const UNIT = { library: 'MUSE_LIBRARY', archive: 'MUSE_ARCHIVE', atelier: 'MUSE_ATELIER' }
const UNIT_ORDER = ['MUSE_ATELIER', 'MUSE_LIBRARY', 'MUSE_ARCHIVE']
const RELINK = [
  { fragrance: 'From the Bookcase', supplierCode: 'FIA261600', was: 'Pepperwood' },
  { fragrance: 'Morning Air', supplierCode: 'FIA261654', was: 'Desert Flowers' },
]
const BY = 'muse-oil-cleanup (owner, 18 Dec 2026)'
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

;(async () => {
  console.log(`${LIVE ? 'LIVE' : 'TEST COPY'} — ${APPLY ? 'APPLYING' : 'DRY RUN, nothing is written'}\n`)
  const c = await pool.connect()
  const q = async (s, a) => (await c.query(s, a)).rows
  const audit = (schema, action, entity, id, name, details) => c.query(
    `INSERT INTO ${schema}.audit_log (user_id, action, entity_type, entity_id, entity_name, details) VALUES (NULL,$1,$2,$3,$4,$5)`,
    [action, entity, id, name, JSON.stringify({ ...details, by: BY })])
  try {
    await c.query('BEGIN')

    console.log('1. The Archive, re-pointed at MUSE\'s own oils')
    for (const r of RELINK) {
      const oils = await q(`SELECT id, "productCode" code, name, exclusivity FROM sa.products
        WHERE category = 'OILS' AND status = 'active' AND upper(trim(supplier_code)) = $1`, [r.supplierCode])
      if (oils.length !== 1 || oils[0].exclusivity !== 'MUSE') {
        console.log(`   ${r.fragrance}: SKIPPED — ${oils.length ? `${oils.length} oil(s) with ${r.supplierCode}, exclusivity ${oils.map((o) => o.exclusivity || 'none').join('/')}` : `no oil has the supplier code ${r.supplierCode}`}. Create "${r.was} – Muse Archive" (exclusive to MUSE) first.`)
        continue
      }
      const oil = oils[0]
      const vs = await q(`SELECT p.id, p.name, p.sku, p.oil_id, o."productCode" from_code, o.name from_name
        FROM sm.products p JOIN sm.products m ON m.id = p.master_product_id LEFT JOIN sa.products o ON o.id = p.oil_id
        WHERE m.business_unit = 'archive' AND NOT COALESCE(p.archived, false) AND p.name ILIKE $1`, [`%${r.fragrance}`])
      if (!vs.length) console.log(`   ${r.fragrance}: no variant found in the catalogue`)
      for (const v of vs) {
        if (v.oil_id === oil.id) { console.log(`   ${v.sku}  already on ${oil.code}`); continue }
        console.log(`   ${v.sku}  ${v.name}: ${v.from_code} ${v.from_name} → ${oil.code} ${oil.name}`)
        await c.query(`UPDATE sm.products SET oil_id = $1 WHERE id = $2`, [oil.id, v.id])
        await audit('sm', 'variant_oil_relinked', 'product', v.id, v.name, {
          sku: v.sku, from: { oil_id: v.oil_id, code: v.from_code, name: v.from_name }, to: { oil_id: oil.id, code: oil.code, name: oil.name } })
      }
    }

    console.log('\n2. MUSE "used by" = the units that sell the oil (+ any unit holding its stock)')
    // A candle names the ordinary oil; its candle version (sa.products.candle_of,
    // D17 Block A) is what is poured, so it is used wherever its parent is sold
    // as a candle (Afterglow: Santal 66 → FRAG_0337).
    const sold = await q(`SELECT DISTINCT p.business_unit bu, p.oil_id, COALESCE(c.id, p.oil_id) AS pours
      FROM sm.products p JOIN sm.products m ON m.id = p.master_product_id
      LEFT JOIN sa.products c ON c.candle_of = p.oil_id AND m.name ILIKE '%candle%'
      WHERE NOT COALESCE(p.archived, false) AND p.shopify_variant_id IS NOT NULL
        AND p.oil_id IS NOT NULL AND p.business_unit IN ('library', 'archive', 'atelier')`)
    const sells = new Map()
    const add = (id, u) => sells.set(id, new Set([...(sells.get(id) || []), u]))
    for (const s of sold) { add(s.oil_id, UNIT[s.bu]); add(s.pours, UNIT[s.bu]) }
    const regs = await q(`SELECT r.id, r.product_id, r.used_by, r.active, p."productCode" code, p.name,
        COALESCE(h.muse, 0)::float muse, COALESCE(h.muse_atelier, 0)::float muse_atelier,
        COALESCE(h.muse_library, 0)::float muse_library, COALESCE(h.muse_archive, 0)::float muse_archive
      FROM sa.fragrance_registrations r JOIN sa.products p ON p.id = r.product_id
      LEFT JOIN sa.sector_held h ON h.product_id = r.product_id
      WHERE r.company = 'MUSE' ORDER BY p."productCode" FOR UPDATE OF r`)
    const regOf = new Set(regs.map((r) => r.product_id))
    let changed = 0, retired = 0
    for (const r of regs) {
      const held = { MUSE_ATELIER: r.muse_atelier, MUSE_LIBRARY: r.muse_library, MUSE_ARCHIVE: r.muse_archive }
      const want = UNIT_ORDER.filter((u) => sells.get(r.product_id)?.has(u) || Math.abs(held[u]) > 0.001)
      const from = UNIT_ORDER.filter((u) => (r.used_by || []).includes(u))
      const keepStock = UNIT_ORDER.filter((u) => !sells.get(r.product_id)?.has(u) && Math.abs(held[u]) > 0.001)
      const retire = r.active && !want.length && Math.abs(r.muse) < 0.001
      if (same(from, want) && !retire) continue
      changed++
      console.log(`   ${r.code} ${r.name}: [${from.join(', ')}] → [${want.join(', ')}]${keepStock.length ? `  (kept ${keepStock.join(', ')}: it holds stock)` : ''}${retire ? '  → MUSE registration retired' : ''}`)
      if (retire) retired++
      await c.query(`UPDATE sa.fragrance_registrations SET used_by = $1, active = $2, updated_at = NOW() WHERE id = $3`,
        [want, retire ? false : r.active, r.id])
      await audit('sa', 'fragrance_registration_updated', 'product', r.product_id, r.name, {
        company: 'MUSE', changes: { used_by: { from, to: want }, ...(retire && { active: { from: true, to: false } }) } })
    }
    const unregistered = [...sells.keys()].filter((id) => !regOf.has(id))
    console.log(`   ${changed} changed, ${retired} retired${unregistered.length ? `; sold but with no MUSE registration: ${unregistered.join(', ')}` : ''}`)

    console.log('\n3. Exclusive to MUSE: no SA registration')
    const excl = await q(`SELECT r.id, r.product_id, p."productCode" code, p.name, (p."currentStock" - COALESCE(h.held, 0))::float sa
      FROM sa.fragrance_registrations r JOIN sa.products p ON p.id = r.product_id LEFT JOIN sa.sector_held h ON h.product_id = p.id
      WHERE r.company = 'SA' AND r.active AND p.exclusivity = 'MUSE' AND p.candle_of IS NULL ORDER BY p."productCode" FOR UPDATE OF r`)
    for (const e of excl) {
      if (Math.abs(e.sa) > 0.001) { console.log(`   ${e.code} ${e.name}: KEPT — SA holds ${(e.sa / 1000).toFixed(2)} L. Move it to MUSE first.`); continue }
      console.log(`   ${e.code} ${e.name}: SA registration retired`)
      await c.query(`UPDATE sa.fragrance_registrations SET active = false, updated_at = NOW() WHERE id = $1`, [e.id])
      await audit('sa', 'fragrance_registration_updated', 'product', e.product_id, e.name, { company: 'SA', changes: { active: { from: true, to: false } } })
    }
    if (!excl.length) console.log('   none')

    if (APPLY) { await c.query('COMMIT'); console.log('\nCommitted.') }
    else { await c.query('ROLLBACK'); console.log('\nDRY RUN: nothing changed. Run again with --apply.') }
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    console.error('STOPPED, nothing changed:', e.message); process.exitCode = 1
  } finally { c.release(); await pool.end() }
})()

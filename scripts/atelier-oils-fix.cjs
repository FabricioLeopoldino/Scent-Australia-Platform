// Atelier oils, put straight (owner and warehouse, 22 Dec 2026). Four oils were
// created on 23 Nov as exclusive to MUSE but registered in no company, so no
// stock could be received or adjusted into them. The warehouse says all four
// are MUSE Atelier (Custom Orders):
//   1. Noosa A, Burberry Goddess Style, Delina Style: registered in MUSE, used
//      by the Atelier (what Register → MUSE → Atelier does on the screen).
//   2. Jojoba Oil Golden is not a fragrance: it is a raw material for lip
//      products, like ethanol. It becomes an Atelier raw material (what the
//      Atelier stock page creates) and the oil FRAG_0350 is deactivated. It has
//      no stock and no movement, so nothing is lost.
// One transaction, every change audited. Never writes to Shopify.
//   node scripts/atelier-oils-fix.cjs                        # dry run, test copy
//   node scripts/atelier-oils-fix.cjs --apply                # writes, test copy
//   node scripts/atelier-oils-fix.cjs --production           # dry run, live
//   node scripts/atelier-oils-fix.cjs --production --apply   # writes, live
require('dotenv').config({ quiet: true })
const LIVE = process.argv.includes('--production')
const APPLY = process.argv.includes('--apply')
const url = (LIVE ? process.env.PLATFORM_DATABASE_URL : process.env.SECTORS_DEV_DATABASE_URL) || ''
const { isTestCopy, isLiveDb } = require('./lib/test-copy.js')
if (!(LIVE ? isLiveDb(url) : isTestCopy(url))) { console.error('Refusing: the database URL is not the expected one.'); process.exit(2) }
process.env.PLATFORM_DATABASE_URL = url
const { pool } = require('../server/sm/db')

const ATELIER_OILS = ['FRAG_0349', 'FRAG_0352', 'FRAG_0353']
const JOJOBA_OIL = 'FRAG_0350'
const JOJOBA_NAME = 'Jojoba Oil Golden'
const BY = 'atelier-oils-fix (owner, 22 Dec 2026)'

;(async () => {
  console.log(`${LIVE ? 'LIVE' : 'TEST COPY'} — ${APPLY ? 'APPLYING' : 'DRY RUN, nothing is written'}\n`)
  const c = await pool.connect()
  const q = async (s, a) => (await c.query(s, a)).rows
  const audit = (schema, action, entity, id, name, details) => c.query(
    `INSERT INTO ${schema}.audit_log (user_id, action, entity_type, entity_id, entity_name, details) VALUES (NULL,$1,$2,$3,$4,$5)`,
    [action, entity, String(id), name, JSON.stringify({ ...details, by: BY })])
  try {
    await c.query('BEGIN')

    console.log('1. Registered in MUSE, used by the Atelier')
    for (const code of ATELIER_OILS) {
      const [oil] = await q(`SELECT id, name, category, status FROM sa.products WHERE "productCode" = $1`, [code])
      if (!oil || oil.category !== 'OILS') { console.log(`   ${code}: SKIPPED — no such oil`); continue }
      const name = oil.name.trim()
      const [reg] = await q(`SELECT id, used_by, active FROM sa.fragrance_registrations WHERE product_id = $1 AND company = 'MUSE' FOR UPDATE`, [oil.id])
      if (reg?.active && (reg.used_by || []).includes('MUSE_ATELIER')) { console.log(`   ${code} ${name}: already registered`); continue }
      if (reg) {
        await c.query(`UPDATE sa.fragrance_registrations SET active = true, updated_at = NOW(),
            used_by = CASE WHEN 'MUSE_ATELIER' = ANY(COALESCE(used_by, '{}')) THEN used_by ELSE array_append(COALESCE(used_by, '{}'), 'MUSE_ATELIER') END
          WHERE id = $1`, [reg.id])
      } else {
        await c.query(`INSERT INTO sa.fragrance_registrations (product_id, company, commercial_name, used_by, active) VALUES ($1, 'MUSE', $2, '{MUSE_ATELIER}', true)`, [oil.id, name])
      }
      await audit('sa', 'fragrance_registered', 'product', oil.id, name, { company: 'MUSE', used_by: 'MUSE_ATELIER' })
      console.log(`   ${code} ${name}: registered in MUSE → Atelier${oil.status === 'inactive' ? '  (NOTE: the oil itself is inactive)' : ''}`)
    }

    console.log('\n2. Jojoba: an Atelier raw material, not a fragrance')
    const have = await q(`SELECT product_code, name FROM sm.products WHERE category = 'RAW_MATERIAL' AND name ILIKE '%jojoba%' AND NOT archived`)
    if (have.length) console.log(`   raw material already exists: ${have.map((h) => `${h.product_code} ${h.name}`).join(', ')}`)
    else {
      const [n] = await q(`SELECT COALESCE(max(CAST(SUBSTRING(product_code FROM '^RAW_([0-9]+)$') AS INTEGER)), 0) + 1 AS num FROM sm.products`)
      const code = `RAW_${String(n.num).padStart(5, '0')}`
      // default_oil_pct NULL: the column's 25 % is for finished goods, not a raw material.
      const [row] = await q(`INSERT INTO sm.products (name, product_code, category, unit, current_stock, segment, default_oil_pct)
        VALUES ($1, $2, 'RAW_MATERIAL', 'ml', 0, 'SM', NULL) RETURNING id`, [JOJOBA_NAME, code])
      await audit('sm', 'product_created', 'product', row.id, JOJOBA_NAME, { product_code: code, category: 'RAW_MATERIAL', segment: 'SM' })
      console.log(`   ${code} ${JOJOBA_NAME}: created (Atelier stock page, raw material, ml, no stock)`)
    }
    const [oil] = await q(`SELECT o.id, o.name, o.status, o."currentStock"::float st,
        (SELECT count(*) FROM sa.transactions t WHERE t.product_id = o.id)::int tx,
        (SELECT count(*) FROM sa.sector_movements m WHERE m.product_id = o.id)::int mv
      FROM sa.products o WHERE o."productCode" = $1`, [JOJOBA_OIL])
    if (!oil) console.log(`   ${JOJOBA_OIL}: not found`)
    else if (oil.status === 'inactive') console.log(`   ${JOJOBA_OIL} ${oil.name}: already inactive`)
    else if (Math.abs(oil.st) > 0.001 || oil.tx || oil.mv) console.log(`   ${JOJOBA_OIL} ${oil.name}: KEPT ACTIVE — it has stock or movements (${oil.st} mL, ${oil.tx + oil.mv} movement(s)). Tell Claude.`)
    else {
      await c.query(`UPDATE sa.products SET status = 'inactive' WHERE id = $1`, [oil.id])
      await audit('sa', 'product_deactivated', 'product', oil.id, oil.name, { productCode: JOJOBA_OIL, category: 'OILS', status: 'inactive' })
      console.log(`   ${JOJOBA_OIL} ${oil.name}: deactivated (no stock, no movements)`)
    }

    if (APPLY) { await c.query('COMMIT'); console.log('\nCommitted.') }
    else { await c.query('ROLLBACK'); console.log('\nDRY RUN: nothing changed. Run again with --apply.') }
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    console.error('STOPPED, nothing changed:', e.message); process.exitCode = 1
  } finally { c.release(); await pool.end() }
})()

// Regression: a MUSE recipe carries a white and a black box; a sale consumes only
// the colour the customer chose, or the default (bom-builder.js, owner 8 Dec 2026).
// Runs on the TEST COPY inside one transaction and ROLLS BACK.
//   node scripts/regression-muse-box-colour.cjs
require('dotenv').config({ quiet: true })
const assert = require('node:assert/strict')
const { isTestCopy } = require('./lib/test-copy.js')
const url = process.env.SECTORS_DEV_DATABASE_URL || ''
if (!isTestCopy(url)) { console.error('Refusing: SECTORS_DEV_DATABASE_URL is not the test copy (TEST_DB_HOST_PREFIX in .env).'); process.exit(2) }
process.env.PLATFORM_DATABASE_URL = url
const { pool } = require('../server/sm/db')
const { computeFinishedGoodBom, boxColourFromProperties, otherBox } = require('../server/sm/services/bom-builder')

;(async () => {
  let pass = 0
  const ok = (cond, msg) => { assert.ok(cond, msg); pass++; console.log(`  ✓ ${msg}`) }

  console.log('1. Reading the choice from the order line')
  ok(boxColourFromProperties([{ name: 'Box Colour', value: 'White' }]) === 'white', '"Box Colour: White" → white')
  ok(boxColourFromProperties([{ name: 'Packaging', value: 'Black box' }]) === 'black', '"Packaging: Black box" → black')
  ok(boxColourFromProperties([{ name: 'Reed Diffuser 1', value: 'Miami' }, { name: 'Finishing touch', value: 'Gold — black text' }]) === null, 'fragrance and finish properties are not a box choice')
  ok(boxColourFromProperties(null) === null, 'no properties → no choice')
  ok(otherBox('box_black', 'white') && !otherBox('box_white', 'white') && !otherBox('core', 'white'), 'only the other colour\'s box is skipped')

  const c = await pool.connect()
  const tq = (t, p) => c.query(t, p)
  try {
    await tq('BEGIN')
    console.log('2. A sale against a recipe with both boxes')
    const v = (await tq(`SELECT v.id, m.product_code master FROM products v JOIN products m ON m.id = v.master_product_id
                          WHERE v.sku = 'Muse_RD00124'`)).rows[0]
    const black = (await tq(`SELECT id FROM products WHERE product_code = 'COMP_00010'`)).rows[0].id
    const white = (await tq(`INSERT INTO products (name, product_code, category, unit, current_stock, segment) VALUES ('Regression White Box','REG_WHITE_BOX','COMPONENT','units',0,'MUSE') RETURNING id`)).rows[0].id
    await tq(`UPDATE product_bom SET component_group = 'box_black' WHERE product_type = $1 AND component_product_id = $2`, [v.master, black])
    await tq(`INSERT INTO product_bom (product_type, component_product_id, quantity_formula, quantity_per_unit, sort_order, component_group, is_active) VALUES ($1,$2,'fixed',1,99,'box_white',true)`, [v.master, white])
    const has = async (props, id) => (await computeFinishedGoodBom(tq, v.id, 2, { properties: props })).materials.some((m) => m.product_id === id)

    ok(await has([{ name: 'Box colour', value: 'White' }], white) && !(await has([{ name: 'Box colour', value: 'White' }], black)), 'white chosen → white box only')
    ok(await has([{ name: 'Box colour', value: 'Black' }], black) && !(await has([{ name: 'Box colour', value: 'Black' }], white)), 'black chosen → black box only')
    ok(await has(null, black) && !(await has(null, white)), 'nothing chosen, no default set → black (as before colours)')
    await tq(`INSERT INTO system_settings (key, value) VALUES ('muse_default_box_colour','white') ON CONFLICT (key) DO UPDATE SET value = 'white'`)
    ok(await has(null, white) && !(await has(null, black)), 'nothing chosen, default white → white box only')
    const m = (await computeFinishedGoodBom(tq, v.id, 2, {})).materials.filter((x) => x.product_id === white)
    ok(m.length === 1 && m[0].qty === 2, 'one box per unit (2 units → 2 boxes)')
    console.log(`\nALL ${pass} CHECKS PASS`)
  } finally {
    await tq('ROLLBACK'); c.release(); await pool.end()
    console.log('Rolled back — the test copy is unchanged.')
  }
})().catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1 })

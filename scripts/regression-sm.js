// ═══════════════════════════════════════════════════════════════════════
// Phase 3c — SM module regression suite (PRD §12 Phase 3c Verify)
//
// Exercises the FULL production flow against a local platform server:
//   catalog seed (suppliers/products/masters — doubles as the SM base data,
//   left in place on purpose) → MUSE order → reserve → start (debit) →
//   line done → complete (leftovers, extra fragrance, MUSE variant + MUS
//   SKU, strength log) → Major Client priority displacement → candle
//   external-processing line ops → hardening checks (uploads 403,
//   sanitized errors).
//
// Usage:  node scripts/regression-sm.js       (server must be running)
// Exit 0 = ALL PASS.
// ═══════════════════════════════════════════════════════════════════════

import 'dotenv/config';
import pkg from 'pg';
import { testCopyUrl } from './lib/test-copy.js';
import bcrypt from 'bcryptjs';
const { Pool } = pkg;

const BASE = process.env.REGRESSION_BASE || 'http://localhost:3000';

const db = new Pool({
  connectionString: testCopyUrl().replace('-pooler.', '.'),
  ssl: { rejectUnauthorized: false },
  options: '-c search_path=sm,public',
});

const results = [];
let TOKEN = null;

function record(name, pass, detail = '') {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

const near = (a, b, eps = 0.011) => Math.abs(parseFloat(a) - parseFloat(b)) < eps;

async function stockOf(id) {
  const r = await db.query(`SELECT current_stock FROM products WHERE id = $1`, [id]);
  return parseFloat(r.rows[0].current_stock);
}

// Fragrance Library oils live in sa.products with a VARCHAR id and their own
// stock column — a MUSE debit lands there, not in sm.products.
async function oilStockOf(oilId) {
  const r = await db.query(`SELECT "currentStock" FROM sa.products WHERE id = $1`, [oilId]);
  return parseFloat(r.rows[0].currentStock);
}

// Phase B (2026-07-29) moved MUSE off the legacy sm FRAGRANCE product onto an
// oil in the shared SA Fragrance Library. Starting a MUSE order therefore
// DEBITS sa.products — real production data. These regression oils are
// disposable rows created here and removed in the teardown, so no real oil is
// ever consumed by a test run. sa.products.id is a VARCHAR, not a sequence.
const TEST_OIL_PREFIX = 'ZZ_REGRESSION_OIL_';
async function ensureTestOil(suffix, name) {
  const id = `${TEST_OIL_PREFIX}${suffix}`;
  await db.query(
    `INSERT INTO sa.products (id, tag, name, category, "productCode", "currentStock", unit, status)
     VALUES ($1, $1, $2, 'OILS', $1, 50000, 'mL', 'active')
     ON CONFLICT (id) DO UPDATE SET "currentStock" = 50000, status = 'active'`,
    [id, name]
  );
  return id;
}
async function dropTestOils() {
  // Attaching an oil to a master CREATES a variant named after the oil
  // (`${master_code}-${slug(oil_code)}`). Dropping only the oils leaves those
  // variants behind with oil_id nulled — dangling MUSE variants that
  // integrity-sm flags forever (caught on 2026-08-07, after the first run of
  // this rewrite left three). Take the variants first, then the oils.
  const orphans = await db.query(
    `SELECT id FROM products WHERE product_code LIKE $1`, [`%${TEST_OIL_PREFIX}%`]);
  const ids = orphans.rows.map((r) => r.id);
  if (ids.length) {
    await db.query(`DELETE FROM transactions WHERE product_id = ANY($1::int[])`, [ids]).catch(() => {});
    await db.query(`DELETE FROM stock_reservations WHERE product_id = ANY($1::int[])`, [ids]).catch(() => {});
    await db.query(`DELETE FROM production_order_components WHERE product_id = ANY($1::int[])`, [ids]).catch(() => {});
    await db.query(`DELETE FROM products WHERE id = ANY($1::int[])`, [ids]);
  }
  // A MUSE debit writes a sector movement too (PRD_LIBRARY_SECTORS.md), which
  // references the oil — left in place it blocks the oil's own deletion.
  await db.query(`DELETE FROM sa.sector_movements WHERE product_id LIKE $1`, [`${TEST_OIL_PREFIX}%`]);
  await db.query(`DELETE FROM sa.transactions WHERE product_id LIKE $1`, [`${TEST_OIL_PREFIX}%`]);
  await db.query(`DELETE FROM sa.products WHERE id LIKE $1`, [`${TEST_OIL_PREFIX}%`]);
}

// find-or-create product by code (idempotent seed)
async function ensureProduct(fields) {
  const existing = await db.query(`SELECT id FROM products WHERE product_code = $1`, [fields.product_code]);
  if (existing.rows[0]) return existing.rows[0].id;
  const r = await api('POST', '/api/sm/products', fields);
  return r.json?.id || r.json?.product?.id;
}

async function setup() {
  const hash = bcrypt.hashSync('RegressionSm1!', 10);
  const u = await db.query(
    `INSERT INTO platform.users (name, password_hash, role, must_change_password)
     VALUES ('__regression_sm', $1, 'root', false)
     ON CONFLICT (name) DO UPDATE SET password_hash = $1, must_change_password = false RETURNING id`,
    [hash]
  );
  const uid = u.rows[0].id;
  await db.query(`INSERT INTO platform.user_modules (user_id, module) VALUES ($1,'SM') ON CONFLICT DO NOTHING`, [uid]);
  await db.query(
    `INSERT INTO users (id, name, password_hash, role) VALUES ($1,'__regression_sm',$2,'root') ON CONFLICT (id) DO NOTHING`,
    [uid, hash]
  );
  const login = await api('POST', '/api/platform/auth/login', { name: '__regression_sm', password: 'RegressionSm1!' });
  if (login.status !== 200) throw new Error('login failed');
  TOKEN = login.json.token;
  return uid;
}

async function main() {
  console.log('══════════ SM REGRESSION SUITE (Phase 3c) ══════════\n');
  // setup() creates a ROOT user whose password is in this file; inside the try
  // so a failed login still reaches the teardown that removes it.
  try {
    await setup();
    // ── Seed catalog (idempotent; intentionally left in place as base data) ──
    const supplier = await api('POST', '/api/sm/suppliers', { name: 'Seed Supplier Co', lead_time: 30 });
    record('seed: supplier', supplier.status === 200 || supplier.status === 201);

    const ethanolId = await ensureProduct({ name: 'Ethanol 96%', product_code: 'RM-ETHANOL', category: 'RAW_MATERIAL', unit: 'ml', current_stock: 100000, min_stock_level: 10000 });
    const bottleId = await ensureProduct({ name: 'Reed Bottle 200ml', product_code: 'CMP-RB200', category: 'COMPONENT', unit: 'units', current_stock: 5000, min_stock_level: 100 });
    const lidId = await ensureProduct({ name: 'Reed Lid', product_code: 'CMP-RLID', category: 'COMPONENT', unit: 'units', current_stock: 5000, min_stock_level: 100 });
    const frag1 = await ensureProduct({ name: 'Santal Bloom', product_code: 'FRAG-SANTAL', category: 'FRAGRANCE', unit: 'ml', current_stock: 50000, min_stock_level: 5000 });
    const frag2 = await ensureProduct({ name: 'Oud Noir', product_code: 'FRAG-OUD', category: 'FRAGRANCE', unit: 'ml', current_stock: 50000, min_stock_level: 5000 });
    record('seed: products (ethanol/bottle/lid/2 fragrances)', [ethanolId, bottleId, lidId, frag1, frag2].every(Boolean));

    // ── MUSE master + 2 Library oils → a variant per oil, each with a store SKU ──
    // Phase B (49d6aaf, 2026-07-29): POST /masters REFUSES fragrance_ids on a MUSE
    // master — that path created variants on the legacy fragrance_id and bypassed
    // the oil model. Oils are attached afterwards, one call per oil, and THAT is
    // what creates the variant. This suite still sent the old payload until
    // 2026-08-07, so every MUSE check below it had been failing since.
    const oil1 = await ensureTestOil('A', '[regression] Santal Bloom Oil');
    const oil2 = await ensureTestOil('B', '[regression] Oud Noir Oil');
    record('seed: two disposable Library oils', !!oil1 && !!oil2);

    let masterId;
    const existingMaster = await db.query(`SELECT id FROM products WHERE product_code = 'RD200_TEST' AND is_master = true`);
    if (existingMaster.rows[0]) {
      masterId = existingMaster.rows[0].id;
      record('master: MUSE master exists (idempotent)', true);
    } else {
      const master = await api('POST', '/api/sm/masters', {
        name: 'Reed Diffuser 200ml TEST',
        product_code: 'RD200_TEST',
        segment: 'MUSE',
        volume_ml: 200,
        default_oil_pct: 25,
        container_name: 'Reed Diffuser',
        bom_components: [
          { component_product_id: bottleId, quantity_formula: 'fixed', quantity_per_unit: 1 },
          { component_product_id: lidId, quantity_formula: 'fixed', quantity_per_unit: 1 },
          { component_product_id: ethanolId, quantity_formula: 'ethanol_pct', quantity_per_unit: 0 },
        ],
        generate_variants: true,
      });
      masterId = master.json?.master?.id;
      record('master: MUSE master created', master.status === 201 && !!masterId, `status=${master.status}`);
    }
    // The guard is part of the contract — assert it stays shut.
    const legacyRejected = await api('POST', '/api/sm/masters', {
      name: 'Legacy Path TEST', product_code: 'RD200_LEGACY_TEST', segment: 'MUSE',
      volume_ml: 200, fragrance_ids: [frag1],
    });
    record('master: MUSE + fragrance_ids is refused (legacy path stays dead)',
      legacyRejected.status === 400 && /do not accept fragrance_ids/.test(legacyRejected.json?.error || ''),
      `status=${legacyRejected.status}`);

    const addOil1 = await api('POST', `/api/sm/masters/${masterId}/fragrances`, { oil_id: oil1 });
    const addOil2 = await api('POST', `/api/sm/masters/${masterId}/fragrances`, { oil_id: oil2 });
    record('master: attaching an oil creates its variant', addOil1.status === 200 && addOil2.status === 200 && !!addOil1.json?.variant_id,
      `${addOil1.status}/${addOil2.status}`);
    const skus = await db.query(`SELECT sku FROM products WHERE master_product_id = $1 ORDER BY sku`, [masterId]);
    // Store SKU pattern (owner 2026-07-12): Muse_<master alpha prefix><5 digits>
    // — matches the SKUs live on the Muse Shopify store (Muse_RD00001…).
    record(
      'master: variants carry store-pattern skus (Muse_XX#####)',
      skus.rows.length >= 2 && skus.rows.every((r) => /^Muse_[A-Z]+\d{5}$/.test(r.sku)),
      JSON.stringify(skus.rows.map((r) => r.sku))
    );

    // ── Collections (17 Nov 2026): a MUSE format is born in a collection, and an
    // oil added to it follows. It used to be born with none, and the start-up
    // backfill then called it 'library' whatever its master was.
    const libUnits = await db.query(
      `SELECT m.business_unit AS master_unit, v.business_unit FROM products v JOIN products m ON m.id = v.master_product_id
        WHERE v.master_product_id = $1 AND v.oil_id = ANY($2::text[])`, [masterId, [oil1, oil2]]);
    record('collection: with none named, the format and its variants are The Library',
      libUnits.rows.length === 2 && libUnits.rows.every((r) => r.master_unit === 'library' && r.business_unit === 'library'),
      JSON.stringify(libUnits.rows));
    const arc = await api('POST', '/api/sm/masters', {
      name: 'Archive Reed 200ml TEST', product_code: 'RD200_ARC_TEST', segment: 'MUSE', business_unit: 'archive', volume_ml: 200,
    });
    const arcId = arc.json?.master?.id;
    const arcOil = arcId ? await api('POST', `/api/sm/masters/${arcId}/fragrances`, { oil_id: oil1 }) : { status: 0 };
    const arcUnits = await db.query(
      `SELECT m.business_unit AS master_unit, v.business_unit FROM products v JOIN products m ON m.id = v.master_product_id
        WHERE v.master_product_id = $1`, [arcId || 0]);
    record('collection: an oil added to an Archive format is an Archive product',
      arc.status === 201 && arcOil.status === 200 && arcUnits.rows.length === 1
        && arcUnits.rows[0].master_unit === 'archive' && arcUnits.rows[0].business_unit === 'archive',
      `${arc.status}/${arcOil.status} ${JSON.stringify(arcUnits.rows)}`);
    const badUnit = await api('POST', '/api/sm/masters', {
      name: 'Bad Unit TEST', product_code: 'RD200_BAD_TEST', segment: 'MUSE', business_unit: 'nowhere', volume_ml: 200,
    });
    record('collection: an unknown collection is refused', badUnit.status === 400, `status=${badUnit.status}`);

    // ── MUSE production order: reserve → start (debit) → complete ──
    const eth0 = await stockOf(ethanolId), fr0 = await oilStockOf(oil1), bot0 = await stockOf(bottleId);
    const variant0 = parseFloat(
      (await db.query(`SELECT COALESCE(MAX(current_stock),0) AS s FROM products WHERE master_product_id = $1 AND oil_id = $2`, [masterId, oil1])).rows[0].s
    );

    const order = await api('POST', '/api/sm/production-orders', {
      order_type: 'STANDARD',
      lines: [{ product_type: 'RD200_TEST', oil_id: oil1, oil_pct: 25, quantity: 10 }],
    });
    const orderId = order.json?.id;
    record('order: MUSE order created', order.status === 201 && !!orderId, order.json?.order_number);

    // The Library oil is NOT a reserved component — it is debited at start — so
    // only the three sm components (bottle, lid, ethanol) reserve here.
    const resv = await db.query(`SELECT COUNT(*) FROM stock_reservations WHERE production_order_id = $1 AND status = 'reserved'`, [orderId]);
    record('order: stock reserved (not debited)', parseInt(resv.rows[0].count) >= 3 && near(await stockOf(ethanolId), eth0));

    // Lifecycle: draft → queued → start (start requires queued|waiting_external)
    await api('PUT', `/api/sm/production-orders/${orderId}/status`, { status: 'queued' });
    const start = await api('POST', `/api/sm/manufacturing/${orderId}/start`);
    const ethAfter = await stockOf(ethanolId), frAfter = await oilStockOf(oil1), botAfter = await stockOf(bottleId);
    // qty10 × 200ml: ethanol 75% = 1500, fragrance 25% = 500, bottle 10
    record('start: debits BOM exactly', start.status === 200 && near(ethAfter, eth0 - 1500) && near(frAfter, fr0 - 500) && near(botAfter, bot0 - 10),
      `eth −${eth0 - ethAfter}, frag −${fr0 - frAfter}, bottle −${bot0 - botAfter}`);

    const lineId = (await db.query(`SELECT id FROM production_order_lines WHERE production_order_id = $1`, [orderId])).rows[0].id;
    await api('POST', `/api/sm/manufacturing/${orderId}/lines/${lineId}/filling-done`);
    const complete = await api('POST', `/api/sm/manufacturing/${orderId}/complete`, {
      notes_on_completion: '[regression] done',
      line_leftovers: [{ line_id: lineId, leftover_formula_ml: 100, extra_fragrance_ml: 50, extra_fragrance_reason: 'weak batch test' }],
    });
    const orderRow = await db.query(`SELECT status FROM production_orders WHERE id = $1`, [orderId]);
    record('complete: MUSE order auto-fulfilled', complete.status === 200 && orderRow.rows[0].status === 'fulfilled');

    const variant = await db.query(
      `SELECT current_stock, sku FROM products WHERE master_product_id = $1 AND oil_id = $2`, [masterId, oil1]
    );
    record('complete: variant stock +10', near(variant.rows[0]?.current_stock, variant0 + 10), `sku=${variant.rows[0]?.sku}, ${variant0}→${variant.rows[0]?.current_stock}`);

    const rf = await db.query(`SELECT current_stock FROM products WHERE category = 'READY_FORMULA' AND name ILIKE '%Santal Bloom%'`);
    record('complete: leftover → READY_FORMULA +100 ml', rf.rows[0] && parseFloat(rf.rows[0].current_stock) >= 100);

    // D17 Block F: the extra top-up on an OIL line leaves the Library and is logged by oil id.
    const frFinal = await oilStockOf(oil1);
    record('complete: extra fragrance on an OIL line debits the oil 50 ml',
      near(frFinal, frAfter - 50), `${frAfter}→${frFinal}`);

    const strength = await db.query(`SELECT actual_pct_used, oil_id FROM fragrance_strength_log WHERE production_order_id = $1`, [orderId]);
    record('complete: one strength-log row for the OIL line, above the standard %',
      strength.rows.length === 1 && strength.rows[0].oil_id === oil1 && parseFloat(strength.rows[0].actual_pct_used) > 25,
      `${strength.rows.length} rows, ${JSON.stringify(strength.rows[0] || {})}`);

    // ── Collections, second path (19 Nov 2026): completing an order for an oil
    // with no product yet under the format creates that product. It too must
    // be born in the format's collection, not left for the boot backfill to
    // call 'library'. oil2 has no product under the Archive test format.
    if (arcId) {
      const arcOrder = await api('POST', '/api/sm/production-orders', {
        order_type: 'STANDARD', lines: [{ product_type: 'RD200_ARC_TEST', oil_id: oil2, oil_pct: 25, quantity: 1 }],
      });
      const arcOrderId = arcOrder.json?.id;
      await api('PUT', `/api/sm/production-orders/${arcOrderId}/status`, { status: 'queued' });
      await api('POST', `/api/sm/manufacturing/${arcOrderId}/start`);
      const arcLine = (await db.query(`SELECT id FROM production_order_lines WHERE production_order_id = $1`, [arcOrderId])).rows[0]?.id;
      await api('POST', `/api/sm/manufacturing/${arcOrderId}/lines/${arcLine}/filling-done`);
      const arcDone = await api('POST', `/api/sm/manufacturing/${arcOrderId}/complete`, { notes_on_completion: '[regression] archive' });
      const made = await db.query(`SELECT business_unit, current_stock FROM products WHERE master_product_id = $1 AND oil_id = $2`, [arcId, oil2]);
      record('collection: a product created by completing an order is born in its format\'s collection',
        arcDone.status === 200 && made.rows.length === 1 && made.rows[0].business_unit === 'archive' && near(made.rows[0].current_stock, 1),
        `${arcOrder.status}/${arcDone.status} ${JSON.stringify(made.rows)}`);
    }

    // ── Major Client priority displacement ──
    // idempotent client (rerun-safe)
    let clientId = (await db.query(`SELECT id FROM clients WHERE name = '[regression] Coco Republic Test' LIMIT 1`)).rows[0]?.id;
    if (!clientId) {
      const cli = await api('POST', '/api/sm/clients', { name: '[regression] Coco Republic Test', is_large_client: true });
      clientId = cli.json?.id;
    }
    // blocker sized against CURRENT availability: reserve all-but-5,000 ml of frag2
    const fr2Stock = await stockOf(frag2);
    const blockerQty = Math.max(1, Math.floor((fr2Stock - 5000) / 50)); // 50 ml frag per unit (200ml × 25%)
    const blocker = await api('POST', '/api/sm/production-orders', {
      order_type: 'STANDARD',
      lines: [{ product_type: 'RD200_TEST', fragrance_id: frag2, oil_pct: 25, quantity: blockerQty }],
    });
    const check = await api('POST', '/api/sm/reservations/check-displacement', {
      client_id: clientId,
      components: [{ product_id: frag2, quantity_required: 15000 }],
    });
    record('major: pre-flight detects displacement need',
      check.status === 200 && check.json?.priority === 'high' && check.json?.any_displacement === true,
      `client=${clientId} blockerQty=${blockerQty} → ${JSON.stringify(check.json)?.slice(0, 120)}`);

    const majorMasterExists = await db.query(`SELECT id FROM products WHERE product_code = 'MAJ_RD200_TEST' AND is_master = true`);
    if (!majorMasterExists.rows[0]) {
      await api('POST', '/api/sm/masters', {
        name: 'Major Reed 200ml TEST', product_code: 'MAJ_RD200_TEST', segment: 'MAJOR', client_id: clientId,
        volume_ml: 200, default_oil_pct: 25,
        bom_components: [{ component_product_id: ethanolId, quantity_formula: 'ethanol_pct', quantity_per_unit: 0 }],
        fragrance_ids: [frag2],
      });
    }
    const majorOrder = await api('POST', '/api/sm/production-orders', {
      client_id: clientId, order_type: 'LARGE_CLIENT', displace_low_priority: true,
      lines: [{ product_type: 'MAJ_RD200_TEST', fragrance_id: frag2, oil_pct: 25, quantity: 300 }], // needs 15,000 ml frag2
    });
    const displaced = await db.query(
      `SELECT COUNT(*) FROM dashboard_alerts WHERE alert_type = 'reservation_displaced' AND related_order_id = $1`,
      [blocker.json?.id]
    );
    record('major: high-priority order displaces + alert raised', majorOrder.status === 201 && parseInt(displaced.rows[0].count) >= 1);

    // cancel both to release reservations (keep DB tidy for reruns)
    await api('DELETE', `/api/sm/production-orders/${blocker.json?.id}?mode=cancel`);
    await api('DELETE', `/api/sm/production-orders/${majorOrder.json?.id}?mode=cancel`);
    const leftover = await db.query(
      `SELECT COUNT(*) FROM stock_reservations WHERE production_order_id IN ($1,$2) AND status = 'reserved'`,
      [blocker.json?.id, majorOrder.json?.id]
    );
    record('major: cancel releases reservations', leftover.rows[0].count === '0');
    // …then discard both so they don't accumulate as cancelled test residue on reruns.
    await api('DELETE', `/api/sm/production-orders/${blocker.json?.id}?mode=discard`).catch(() => {});
    await api('DELETE', `/api/sm/production-orders/${majorOrder.json?.id}?mode=discard`).catch(() => {});

    // ── Candle line: send-for-filling → waiting_external → receive ──
    const candleMasterExists = await db.query(`SELECT id FROM products WHERE product_code = 'CANDLE_240G' AND is_master = true`);
    if (!candleMasterExists.rows[0]) {
      // Same Phase B rule as above: a MUSE master takes no fragrance_ids; the oil
      // is attached afterwards and that call is what creates the variant.
      const cm = await api('POST', '/api/sm/masters', {
        name: 'Candle 240g TEST', product_code: 'CANDLE_240G', segment: 'MUSE', volume_ml: 240,
        default_oil_pct: 12, is_candle: true,
        bom_components: [{ component_product_id: ethanolId, quantity_formula: 'ethanol_pct', quantity_per_unit: 0 }],
      });
      if (cm.json?.master?.id) await api('POST', `/api/sm/masters/${cm.json.master.id}/fragrances`, { oil_id: oil1 });
    }
    const candleOrder = await api('POST', '/api/sm/production-orders', {
      order_type: 'STANDARD',
      lines: [{ product_type: 'CANDLE_240G', oil_id: oil1, oil_pct: 12, quantity: 5 }],
    });
    const cOrderId = candleOrder.json?.id;
    const cLineId = candleOrder.json?.lines?.[0]?.id;
    await api('POST', `/api/sm/manufacturing/${cOrderId}/lines/${cLineId}/send-for-filling`, { supplier: 'Filling Co' });
    const waiting = await db.query(`SELECT status FROM production_orders WHERE id = $1`, [cOrderId]);
    record('candle: send-for-filling → waiting_external', waiting.rows[0].status === 'waiting_external');
    const recv = await api('POST', `/api/sm/manufacturing/${cOrderId}/lines/${cLineId}/receive-from-filling`);
    const lineRow = await db.query(`SELECT line_status, candle_status FROM production_order_lines WHERE id = $1`, [cLineId]);
    record('candle: receive-from-filling → line done', recv.status === 200 && lineRow.rows[0].candle_status === 'received_from_filling' && lineRow.rows[0].line_status === 'done');
    await api('DELETE', `/api/sm/production-orders/${cOrderId}?mode=cancel`).catch(() => {});

    // ── Returns: a registered return must be recorded as type='return' (not 'add'),
    //    so it shows in the Returns list and is distinguishable in the audit trail.
    //    Regression for the fixed /stock/return path (the page used to post to
    //    /stock/add, which hardcodes type='add' → returns never appeared in their
    //    own list). Restores stock + deletes the row, no residue. ──
    const retBefore = await stockOf(frag1);
    const ret = await api('POST', '/api/sm/stock/return', { product_id: frag1, quantity: 5, notes: '__regression_return' });
    const retAfter = await stockOf(frag1);
    record('returns: /stock/return adds stock (+5)', ret.status === 200 && near(retAfter, retBefore + 5), `${retBefore}→${retAfter}`);
    const retTx = await db.query(
      `SELECT COUNT(*)::int n FROM transactions WHERE product_id = $1 AND type = 'return' AND notes LIKE '%__regression_return%'`, [frag1]
    );
    record('returns: recorded as type=return (not add)', retTx.rows[0].n === 1, `rows=${retTx.rows[0].n}`);
    const retList = await api('GET', '/api/sm/transactions?type=return');
    record('returns: shows in the Returns list (type=return filter)',
      Array.isArray(retList.json) && retList.json.some((t) => /__regression_return/.test(t.notes || '')));
    // Date filter in Sydney days (5 Nov 2026 time-zone audit). created_at is UTC;
    // 20:30 UTC on 4 Nov is 07:30 on 5 Nov in Sydney — a warehouse morning.
    await db.query(`UPDATE transactions SET created_at = '2026-11-04 20:30:00' WHERE product_id = $1 AND notes LIKE '%__regression_return%'`, [frag1]);
    const day = async (d) => ((await api('GET', `/api/sm/transactions?type=return&from=${d}T00:00:00&to=${d}T23:59:59`)).json || [])
      .some((t) => /__regression_return/.test(t.notes || ''));
    const on5 = await day('2026-11-05');
    const on4 = await day('2026-11-04');
    record('dates: a 07:30 Sydney movement is in its own Sydney day, not the UTC one', on5 && !on4, `5 Nov=${on5} 4 Nov=${on4}`);
    await db.query(`UPDATE products SET current_stock = $1 WHERE id = $2`, [retBefore, frag1]);
    await db.query(`DELETE FROM transactions WHERE product_id = $1 AND notes LIKE '%__regression_return%'`, [frag1]);

    // ── Draft-only edit guard: a production order can be edited ONLY while 'draft'
    //    — once it leaves draft, its lines/reservations are locked. Fixture is
    //    fully discarded afterwards. ──
    const dOrder = await api('POST', '/api/sm/production-orders', {
      order_type: 'STANDARD',
      lines: [{ product_type: 'RD200_TEST', fragrance_id: frag1, oil_pct: 25, quantity: 1 }],
    });
    const dId = dOrder.json?.id;
    const editDraft = await api('PUT', `/api/sm/production-orders/${dId}`, {
      lines: [{ product_type: 'RD200_TEST', fragrance_id: frag1, oil_pct: 25, quantity: 2 }],
    });
    record('draft-edit: a draft order CAN be edited', editDraft.status === 200, `status=${editDraft.status}`);
    await api('PUT', `/api/sm/production-orders/${dId}/status`, { status: 'confirmed' });
    const editLocked = await api('PUT', `/api/sm/production-orders/${dId}`, {
      lines: [{ product_type: 'RD200_TEST', fragrance_id: frag1, oil_pct: 25, quantity: 3 }],
    });
    record('draft-edit: a non-draft order is refused (400)',
      editLocked.status === 400 && /Only draft orders/.test(editLocked.json?.error || ''), `status=${editLocked.status}`);
    await api('DELETE', `/api/sm/production-orders/${dId}?mode=cancel`).catch(() => {});
    await api('DELETE', `/api/sm/production-orders/${dId}?mode=discard`).catch(() => {});

    // ── D14 Fragrance Library oil VISIBILITY (bug 2026-07-21): an oil picked from
    //    the Library is stored on the line (oil_id + oil_qty_ml), debited at start,
    //    NOT a reserved component — but it must still be VISIBLE in the BOM preview,
    //    the order detail, and the Shopify draft title (was showing 'N/A'). No oil
    //    is consumed here (the order is never started), then it's discarded. ──
    const saOil = (await db.query(`SELECT id, name, "productCode" AS code FROM sa.products WHERE category = 'OILS' ORDER BY id LIMIT 1`)).rows[0];
    if (!saOil) { record('fraglib-vis: an SA oil exists to test with', false); }
    else {
      // (a) BOM preview surfaces the oil line (50 mL = 1 × 200 × 25%)
      const prev = await api('POST', '/api/sm/bom-preview', {
        lines: [{ product_type: 'RD200_TEST', oil_id: saOil.id, oil_pct: 25, quantity: 1 }],
      });
      const prevComps = prev.json?.[0] || []; // endpoint returns an array of component-arrays
      const prevOil = prevComps.find((c) => c.source === 'fragrance_library');
      record('fraglib-vis: BOM preview shows the Library oil (50 mL)',
        !!prevOil && prevOil.product_name === saOil.name && near(prevOil.quantity_required, 50),
        `oil=${JSON.stringify(prevOil && { n: prevOil.product_name, q: prevOil.quantity_required })}`);

      // (b) order detail surfaces the oil as a component + resolves oil_name
      const oOrder = await api('POST', '/api/sm/production-orders', {
        order_type: 'STANDARD',
        lines: [{ product_type: 'RD200_TEST', oil_id: saOil.id, oil_pct: 25, quantity: 1 }],
      });
      const oId = oOrder.json?.id;
      const detail = await api('GET', `/api/sm/production-orders/${oId}`);
      const line0 = detail.json?.lines?.[0] || {};
      const detailOil = (line0.components || []).find((c) => c.source === 'fragrance_library');
      record('fraglib-vis: order detail shows the oil component (50 mL) + oil_name',
        !!detailOil && detailOil.product_name === saOil.name && near(detailOil.quantity_required, 50) && line0.oil_name === saOil.name,
        `oil=${JSON.stringify(detailOil && { n: detailOil.product_name, q: detailOil.quantity_required })}`);

      // (c) the Shopify draft title resolves the oil name (no more 'N/A') — assert
      //     the exact resolution the title builder uses (variant→fragrance→oil→N/A)
      const titleRow = (await db.query(
        `SELECT COALESCE(pol.variant_name, pf.name, oil.name, 'N/A') AS scent
         FROM production_order_lines pol
         LEFT JOIN products pf ON pol.fragrance_id = pf.id
         LEFT JOIN sa.products oil ON oil.id = pol.oil_id
         WHERE pol.production_order_id = $1`, [oId]
      )).rows[0];
      record('fraglib-vis: Shopify draft title resolves oil name (not N/A)',
        titleRow?.scent === saOil.name, `scent=${titleRow?.scent}`);

      await api('DELETE', `/api/sm/production-orders/${oId}?mode=cancel`).catch(() => {});
      await api('DELETE', `/api/sm/production-orders/${oId}?mode=discard`).catch(() => {});
    }

    // ── Hardening (Phase 3b) ──
    const upload = await api('PATCH', `/api/sm/products/${frag1}/image`, { image_data: 'data:image/png;base64,AAAA' });
    record('hardening: upload endpoint 403 behind FEATURE_UPLOADS', upload.status === 403);

    const dbErr = await api('POST', '/api/sm/stock/add', { product_id: 'not-a-number', quantity: 5 });
    record('hardening: DB error sanitized (no pg message leaked)', dbErr.status === 500 && dbErr.json?.error === 'Internal server error');

    const bizErr = await api('POST', '/api/sm/stock/remove', { product_id: ethanolId, quantity: 99999999 });
    record('hardening: business error passes allowlist', bizErr.status === 400 && /^Insufficient stock/.test(bizErr.json?.error || ''));
  } finally {
    // The disposable Library oils and the sa.transactions rows their debit wrote
    // must not survive the run — sa is production data.
    await dropTestOils().catch((e) => console.error(`teardown: could not drop test oils — ${e.message}`));
    await db.query(`DELETE FROM products WHERE product_code = 'RD200_LEGACY_TEST'`).catch(() => {});
    await db.query(`DELETE FROM transactions WHERE product_id IN (SELECT id FROM products WHERE master_product_id IN (SELECT id FROM products WHERE product_code = 'RD200_ARC_TEST'))`).catch(() => {});
    await db.query(`DELETE FROM products WHERE master_product_id IN (SELECT id FROM products WHERE product_code = 'RD200_ARC_TEST')`).catch(() => {});
    await db.query(`DELETE FROM products WHERE product_code IN ('RD200_ARC_TEST', 'RD200_BAD_TEST')`).catch(() => {});
    // sm.audit_log's FK is ON DELETE SET NULL too: the suite's own audit rows would stay behind, unowned.
    await db.query(`DELETE FROM audit_log WHERE user_id IN (SELECT id FROM users WHERE name = '__regression_sm')`);
    await db.query(`DELETE FROM users WHERE name = '__regression_sm'`);
    // platform.audit_log's FK is ON DELETE SET NULL: the login row would stay behind, unowned.
    await db.query(`DELETE FROM platform.audit_log WHERE user_id IN (SELECT id FROM platform.users WHERE name = '__regression_sm')`);
    await db.query(`DELETE FROM platform.users WHERE name = '__regression_sm'`);
    await db.end();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n══════════ RESULT: ${failed.length === 0 ? '✅ ALL PASS' : `❌ ${failed.length} FAILED`} (${results.length} checks) ══════════`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('Regression error:', e);
  process.exit(1);
});

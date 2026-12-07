const { withTransaction } = require('../db')
const { enqueueInventoryAdjust } = require('./shopify-sync')

// opts.skipShopifyPush — set for movements that ORIGINATED in Shopify (a retail
// sale or its reversal). Shopify already applied them to its own inventory
// (our MUSE products publish with inventory_management:'shopify'), so pushing
// the delta back would deduct it a SECOND time. Movements that originate here
// (production, manual adjust, receiving) still push — we stay the source of truth.
async function adjustProductStock(productId, delta, type, notes, userId, orderId, lineId, qFn, opts = {}) {
  // The stock change and its ledger row are one write. Without the caller's
  // transaction (/stock/add, /remove, /return) a failed INSERT left the stock
  // changed with no ledger row and the user shown an error (QA, 7 Nov 2026).
  if (!qFn) {
    return withTransaction((client) => adjustProductStock(productId, delta, type, notes, userId, orderId, lineId,
      (text, params) => client.query(text, params), opts))
  }
  const qry = qFn
  const shared = (await qry(`SELECT sa_product_id FROM products WHERE id = $1`, [productId])).rows[0]?.sa_product_id
  if (shared) return adjustSharedWithSa(qry, productId, shared, delta, type, notes, userId, orderId, lineId, opts)
  // Guard: prevent stock going negative (deductions only).
  // opts.allowNegative — opt-out for movements that record a PHYSICAL fact which
  // already happened and cannot be refused: a MUSE retail sale Shopify already
  // shipped. Refusing it would roll back the whole fulfillment and lose the sale;
  // instead we record it and let the balance go negative (a signal to investigate,
  // mirroring the SA/oil model). Start Production passes it too (owner, 10–11 Nov
  // 2026: a shortage warns and never blocks). Manual removals keep the guard.
  if (delta < 0 && !opts.allowNegative) {
    const check = await qry(`SELECT current_stock, product_code, name FROM products WHERE id = $1`, [productId])
    if (!check.rows[0]) throw new Error('Product not found')
    const c = check.rows[0]
    const newStock = parseFloat(c.current_stock) + delta
    if (newStock < 0) throw new Error(`Insufficient stock of ${c.product_code} ${c.name}: available ${parseFloat(c.current_stock)}, requested ${Math.abs(delta)}`)
  }
  const result = await qry(`UPDATE products SET current_stock = current_stock + $1 WHERE id = $2 RETURNING *`, [delta, productId])
  const p = result.rows[0]
  if (!p) throw new Error('Product not found')
  await qry(
    `INSERT INTO transactions (product_id, product_code, product_name, category, type, quantity, unit, balance_after, notes, production_order_id, production_order_line_id, user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [p.id, p.product_code, p.name, p.category, type, Math.abs(delta), p.unit, p.current_stock, notes || null, orderId || null, lineId || null, userId || null]
  )
  // System is the source of truth — push the delta to Shopify if this product is published there
  if (p.shopify_inventory_item_id && !opts.skipShopifyPush) {
    await enqueueInventoryAdjust(p.id, delta).catch(() => {})
  }
  return p
}

// A material whose stock is SA's (sm.products.sa_product_id; owner, 8 Dec 2026:
// ethanol is one stock for SA and MUSE). The movement is written on the SA item —
// its balance and a line in SA's own ledger, so SA's screens and reconciliation
// see it — and the sm row mirrors the new balance with its usual ledger line.
// Same rules as above: never below zero unless the caller allows it.
async function adjustSharedWithSa(qry, productId, saId, delta, type, notes, userId, orderId, lineId, opts) {
  const sa = (await qry(`SELECT id, "productCode", name, category, unit, "currentStock", "unitPerBox" FROM sa.products WHERE id = $1 FOR UPDATE`, [saId])).rows[0]
  if (!sa) throw new Error(`This material points to SA product ${saId}, which does not exist`)
  const newStock = (parseFloat(sa.currentStock) || 0) + delta
  if (delta < 0 && !opts.allowNegative && newStock < 0) {
    throw new Error(`Insufficient stock of ${sa.productCode} ${sa.name} (shared with SA): available ${parseFloat(sa.currentStock)}, requested ${Math.abs(delta)}`)
  }
  // sa.products' own trigger names an unqualified SA table, so the write runs
  // with SA first on the search path (as consumeFragranceOil does), then back.
  await qry(`SET LOCAL search_path TO sa, public`)
  try {
    await qry(`UPDATE sa.products SET "currentStock" = $1, "stockBoxes" = $2 WHERE id = $3`,
      [newStock, Math.floor(newStock / (parseFloat(sa.unitPerBox) || 1)), sa.id])
  } finally {
    await qry(`SET LOCAL search_path TO sm, public`)
  }
  await qry(
    `INSERT INTO sa.transactions (product_id, product_code, product_name, category, type, quantity, unit, balance_after, notes, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [sa.id, sa.productCode, sa.name, sa.category, delta < 0 ? 'remove' : 'add', Math.abs(delta), sa.unit, newStock,
      `MUSE ${type}: ${notes || ''}`.trim(), delta < 0 ? 'production' : 'other'])
  const p = (await qry(`UPDATE products SET current_stock = $1 WHERE id = $2 RETURNING *`, [newStock, productId])).rows[0]
  await qry(
    `INSERT INTO transactions (product_id, product_code, product_name, category, type, quantity, unit, balance_after, notes, production_order_id, production_order_line_id, user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [p.id, p.product_code, p.name, p.category, type, Math.abs(delta), p.unit, newStock, `${notes || ''} (stock shared with SA ${sa.productCode})`.trim(),
      orderId || null, lineId || null, userId || null]
  )
  return p
}

module.exports = { adjustProductStock }

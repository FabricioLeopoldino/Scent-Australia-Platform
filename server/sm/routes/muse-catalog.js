// The "New from Shopify" panel (PRD_MUSE_SHOPIFY_CATALOG.md): what the MUSE store
// sent that needs a person, the two links (fragrance, format) and a full re-read.
const express = require('express')
const { sanitizeError } = require('../errors')
const { query, withTransaction } = require('../db')
const { auth, requireRole } = require('../auth')
const sync = require('../services/muse-catalog-sync')

const router = express.Router()
const fail = (res, e) => res.status(e.status || 500).json({ error: e.status ? e.message : sanitizeError(e) })

router.get('/muse-catalog/pending', auth, async (req, res) => {
  try {
    const rows = (await query(`SELECT * FROM muse_shopify_pending ORDER BY collection, product_title, variant_title`)).rows
    const masters = (await query(`SELECT id, product_code, name, business_unit FROM products
                                   WHERE is_master AND segment = 'MUSE' AND NOT COALESCE(archived,false) ORDER BY business_unit, product_code`)).rows
    res.json({ pending: rows, masters })
  } catch (e) { fail(res, e) }
})

router.post('/muse-catalog/link-fragrance', auth, requireRole('admin', 'root'), async (req, res) => {
  try {
    const { shopify_product_id: shopifyProductId, oil_id: oilId } = req.body || {}
    if (!shopifyProductId || !oilId) return res.status(400).json({ error: 'shopify_product_id and oil_id are required' })
    const rows = await withTransaction((c) => sync.linkFragrance((t, p) => c.query(t, p), { shopifyProductId, oilId, userId: req.user.id }))
    res.json({ linked: rows.map((r) => r.sku) })
  } catch (e) { fail(res, e) }
})

router.post('/muse-catalog/link-format', auth, requireRole('admin', 'root'), async (req, res) => {
  try {
    const { collection, format_name: formatName, master_id: masterId } = req.body || {}
    if (!collection || !formatName || !masterId) return res.status(400).json({ error: 'collection, format_name and master_id are required' })
    await withTransaction((c) => sync.linkFormat((t, p) => c.query(t, p), { collection, formatName, masterId, userId: req.user.id }))
    // The variants that waited for this format can be created now.
    const ids = (await query(`SELECT DISTINCT shopify_product_id FROM muse_shopify_pending WHERE collection = $1 AND lower(format_name) = lower($2)`,
      [collection, formatName])).rows.map((r) => r.shopify_product_id)
    const results = []
    for (const id of ids) results.push(await sync.syncProductById(id, { userId: req.user.id }))
    res.json({ products_reread: ids.length, created: results.flatMap((r) => r.created || []) })
  } catch (e) { fail(res, e) }
})

// Re-read every Library / Atelier / Archive product. dry_run shows what would change.
router.post('/muse-catalog/check-store', auth, requireRole('admin', 'root'), async (req, res) => {
  try {
    const r = await sync.syncAll({ dryRun: !!(req.body && req.body.dry_run), userId: req.user.id })
    res.json({ products: r.products, created: r.created, updated: r.updated.length, unchanged: r.unchanged, archived: r.archived.length, issues: r.issues.length })
  } catch (e) { fail(res, e) }
})

module.exports = router

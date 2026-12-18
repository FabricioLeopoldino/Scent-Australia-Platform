// MUSE catalogue comes from Shopify (PRD_MUSE_SHOPIFY_CATALOG.md, owner 7 Dec 2026).
//
// Shopify owns a MUSE product's identity: name, SKU, barcode, price, status,
// collection and format. The platform owns what Shopify does not know: the oil
// and the recipe (the format master's bill of materials). It NEVER writes to
// the store.
//
// A variant whose oil or format cannot be known without a guess is created
// without an oil (or not at all) and shows in the "New from Shopify" panel,
// where a person links it.
const { pool } = require('../db')
const { shopifyGraphQL } = require('./shopify-sync')
const { canUseOil, SECTOR_FOR_UNIT } = require('./fragrance-library')

const COLLECTIONS = { 'The Library': 'library', 'The Atelier': 'atelier', 'The Archive': 'archive' }
// Store products that are not stock, by Shopify product id. Their lines move
// nothing and raise nothing, here and in the order/shipment webhooks.
// "Fragrance samples" sells paper scent strips under The Library's Adventure
// codes (Muse_TS00001 / Muse_RS00001), so until this a sample sold deducted an
// Adventure Travel Spray or Room Spray (owner, 7 Dec 2026: "se for strips não
// tem pq controlar isso").
const IGNORED_PRODUCTS = { '9534096212181': 'Fragrance samples (paper strips, not stock)' }
const isIgnoredProduct = (id) => Boolean(id && IGNORED_PRODUCTS[String(id).split('/').pop()])
const PRODUCT_FIELDS = `id title status productType
  collections(first: 20) { nodes { title } }
  variants(first: 100) { nodes { id title sku barcode price selectedOptions { name value } } }`

// The store's three shapes (read 7 Dec 2026): the Library and the Archive have one
// product per fragrance with the formats as variants; the Atelier has one product
// per format, titled by it, with the fragrances as variants.
function variantFormat(unit, product, variant) {
  if (unit === 'atelier') return product.title.trim()
  const opt = (variant.selectedOptions || []).find((o) => /format/i.test(o.name))
  return (opt ? opt.value : variant.title).trim()
}
function fragranceName(unit, product, variant) {
  return (unit === 'atelier' ? variant.title : product.title).trim()
}
// Library Muse_RD00124 / Atelier MUSE-ATL-RD-00124 → 124; the Archive has no number.
function libraryNumber(sku) {
  const m = /^Muse_[A-Z]{2}(\d{5})$/.exec(sku) || /^MUSE-ATL-[A-Z]{2}-(\d{5})$/.exec(sku)
  return m ? Number(m[1]) : null
}
function codeSuffix(sku) {
  const n = libraryNumber(sku)
  if (n != null) return `FRAG_${String(n).padStart(5, '0')}`
  const a = /^MUSE-ARC-([A-Z0-9]+)-[A-Z]{2}$/.exec(sku)
  return a ? a[1] : sku
}
// products.shopify_*_id are BIGINT (as muse-fragrance.js stores them); GraphQL gives gids.
const idNum = (gid) => (gid ? String(gid).split('/').pop() : null)
const MUSE_CODE = /^(Muse_|MUSE-)/i
const num = (v) => (v == null || v === '' ? null : Number(v))

async function recordIssue(tq, p, v, unit, format, reason) {
  await tq(
    `INSERT INTO muse_shopify_pending (shopify_variant_id, shopify_product_id, product_title, variant_title, sku, collection, format_name, reason, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
     ON CONFLICT (shopify_variant_id) DO UPDATE SET product_title = EXCLUDED.product_title, variant_title = EXCLUDED.variant_title,
       sku = EXCLUDED.sku, collection = EXCLUDED.collection, format_name = EXCLUDED.format_name, reason = EXCLUDED.reason, updated_at = NOW()`,
    [v ? v.id : `${p.id}#product`, p.id, p.title, v ? v.title : null, v ? v.sku || null : null, unit, format, reason])
}

// The oil a NEW variant can take without a guess.
async function knownOil(tq, unit, product, sku) {
  const n = libraryNumber(sku)
  if (unit === 'atelier' && n != null) {
    // The Atelier's number is the Library's (atelier-register.mjs, 16 Nov).
    const r = await tq(`SELECT oil_id FROM products WHERE business_unit = 'library' AND sku ~ $1 AND oil_id IS NOT NULL AND NOT COALESCE(archived,false) LIMIT 1`,
      [`^Muse_[A-Z]{2}${String(n).padStart(5, '0')}$`])
    if (r.rows[0]) return r.rows[0].oil_id
  }
  // A sibling format on the same Shopify product that already has its oil.
  const skus = product.variants.nodes.map((x) => x.sku).filter(Boolean)
  const r = await tq(`SELECT DISTINCT oil_id FROM products WHERE (sku = ANY($1) OR shopify_product_id = $2) AND oil_id IS NOT NULL AND NOT is_master`,
    [skus, idNum(product.id)])
  return r.rows.length === 1 ? r.rows[0].oil_id : null
}

// One Shopify product → platform. Returns what happened, for the dry run and the panel.
async function syncProduct(tq, product, { userId = null } = {}) {
  const out = { created: [], updated: [], issues: [], unchanged: 0, ignored: false }
  const units = [...new Set(product.collections.nodes.map((c) => COLLECTIONS[c.title.trim()]).filter(Boolean))]
  if (units.length === 0 || isIgnoredProduct(product.id)) {
    // Not a Library / Atelier / Archive product (bundles, samples, services): not ours to manage.
    await tq(`DELETE FROM muse_shopify_pending WHERE shopify_product_id = $1`, [product.id])
    out.ignored = true
    return out
  }
  if (units.length > 1) {
    await recordIssue(tq, product, null, units.join('+'), null, `In more than one collection: ${units.join(', ')}`)
    out.issues.push({ title: product.title, reason: 'more than one collection' })
    return out
  }
  const unit = units[0]
  const type = (product.productType || '').trim()
  if (type && COLLECTIONS[type] && COLLECTIONS[type] !== unit) {
    await recordIssue(tq, product, null, unit, null, `Type says "${type}" but the collection is ${unit}`)
    out.issues.push({ title: product.title, reason: 'type and collection disagree' })
    return out
  }
  // Every issue of this product is re-decided below, so the old ones go first.
  await tq(`DELETE FROM muse_shopify_pending WHERE shopify_product_id = $1`, [product.id])
  const archivedOnStore = product.status === 'ARCHIVED'

  // Read once per product, not per variant: an Atelier product has 87 variants.
  const skus = product.variants.nodes.map((x) => (x.sku || '').trim()).filter(Boolean)
  const bySku = new Map()
  for (const r of (await tq(`SELECT id, name, sku, barcode, price, archived, business_unit, shopify_variant_id, shopify_product_id, oil_id
                               FROM products WHERE sku = ANY($1) AND NOT is_master FOR UPDATE`, [skus])).rows) {
    bySku.set(r.sku, [...(bySku.get(r.sku) || []), r])
  }
  const maps = new Map((await tq(`SELECT lower(f.format_name) AS k, m.id, m.product_code, m.name, m.volume_ml, m.default_oil_pct
                                    FROM muse_format_map f JOIN products m ON m.id = f.master_product_id WHERE f.collection = $1`, [unit])).rows.map((r) => [r.k, r]))

  for (const v of product.variants.nodes) {
    const sku = (v.sku || '').trim()
    const format = variantFormat(unit, product, v)
    if (!sku) {
      // A draft is marketing preparing or testing something ("Room Spray (Copy)",
      // owner 7 Dec): it cannot be sold, so a missing SKU there is not yet a problem.
      if (product.status === 'DRAFT') continue
      await recordIssue(tq, product, v, unit, format, 'No SKU on the store')
      out.issues.push({ title: `${product.title} / ${v.title}`, reason: 'no SKU' })
      continue
    }
    const rows = bySku.get(sku) || []
    if (rows.length > 1 || (rows[0] && rows[0].shopify_variant_id && String(rows[0].shopify_variant_id) !== idNum(v.id))) {
      await recordIssue(tq, product, v, unit, format, `SKU ${sku} is on more than one product`)
      out.issues.push({ title: `${product.title} / ${v.title}`, sku, reason: 'duplicate SKU' })
      continue
    }
    const map = maps.get(format.toLowerCase())
    const name = map ? `${map.name} — ${fragranceName(unit, product, v)}` : null

    if (rows[0]) {
      const p = rows[0]
      if (p.business_unit !== unit) {
        await recordIssue(tq, product, v, unit, format, `${sku} is a ${p.business_unit} product in the platform, the store has it in ${unit}`)
        out.issues.push({ title: `${product.title} / ${v.title}`, sku, reason: 'collection changed' })
        continue
      }
      // Shopify's values win; an empty one on the store never blanks the platform's.
      // Except a barcode written as a MUSE code that is not this variant's own SKU:
      // on 7 Dec nine store variants carried a neighbour's code (Muse_RD00017 →
      // "Muse_RS00017", Muse_RD00078 → "Muse_RD00079"). A typo on the store, so it is
      // shown on the panel and not copied. A real barcode (EAN digits) is copied.
      let barcode = v.barcode || p.barcode
      if (v.barcode && v.barcode !== sku && MUSE_CODE.test(v.barcode)) {
        await recordIssue(tq, product, v, unit, format, `Barcode on the store is "${v.barcode}", not this variant's own code (${sku}) — fix it on the store`)
        out.issues.push({ title: `${product.title} / ${v.title}`, sku, reason: 'barcode is not this variant\'s own code' })
        barcode = p.barcode
      }
      const want = { name: name || p.name, barcode, price: num(v.price) ?? num(p.price), archived: archivedOnStore }
      const changes = {}
      if (want.name !== p.name) changes.name = { from: p.name, to: want.name }
      if ((want.barcode || null) !== (p.barcode || null)) changes.barcode = { from: p.barcode, to: want.barcode }
      if (want.price !== num(p.price)) changes.price = { from: num(p.price), to: want.price }
      if (want.archived !== !!p.archived) changes.archived = { from: !!p.archived, to: want.archived }
      const idsMissing = String(p.shopify_variant_id) !== idNum(v.id) || String(p.shopify_product_id) !== idNum(product.id)
      if (Object.keys(changes).length || idsMissing) {
        await tq(`UPDATE products SET name = $1, barcode = $2, price = $3, archived = $4, shopify_variant_id = $5, shopify_product_id = $6, shopify_synced_at = NOW() WHERE id = $7`,
          [want.name, want.barcode, want.price, want.archived, idNum(v.id), idNum(product.id), p.id])
      }
      if (Object.keys(changes).length) {
        await tq(`INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details) VALUES ($1,'muse_shopify_product_updated','product',$2,$3,$4)`,
          [userId, p.id, sku, JSON.stringify({ changes, shopify_product_id: product.id })])
        out.updated.push({ sku, changes })
      } else out.unchanged++
      if (!p.oil_id) await recordIssue(tq, product, v, unit, format, 'Link the fragrance')
      continue
    }

    // A new SKU.
    if (archivedOnStore) continue // nothing to create for a product the store has already retired
    if (!map) {
      await recordIssue(tq, product, v, unit, format, `Format "${format}" is not linked to a bill of materials`)
      out.issues.push({ title: `${product.title} / ${v.title}`, sku, reason: `unknown format "${format}"` })
      continue
    }
    const oil = await knownOil(tq, unit, product, sku)
    // Two store formats may share one recipe; the code then carries the SKU to stay unique.
    let code = `${map.product_code}-${codeSuffix(sku)}`
    if ((await tq(`SELECT 1 FROM products WHERE product_code = $1`, [code])).rows[0]) code = `${map.product_code}-${sku}`
    const row = (await tq(
      `INSERT INTO products (name, product_code, sku, barcode, category, unit, current_stock, segment, master_product_id, oil_id,
                             volume_ml, default_oil_pct, price, business_unit, shopify_variant_id, shopify_product_id, shopify_synced_at)
       VALUES ($1,$2,$3,$4,'FINISHED_GOOD','units',0,'MUSE',$5,$6,$7,$8,$9,$10,$11,$12,NOW()) RETURNING id`,
      [name, code, sku, v.barcode || sku, map.id, oil, map.volume_ml, map.default_oil_pct,
        num(v.price), unit, idNum(v.id), idNum(product.id)])).rows[0]
    await tq(`INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details) VALUES ($1,'muse_shopify_product_created','product',$2,$3,$4)`,
      [userId, row.id, sku, JSON.stringify({ name, master: map.product_code, unit, oil_id: oil, shopify_product_id: product.id })])
    if (oil) await registerOil(tq, oil, unit, fragranceName(unit, product, v), userId)
    else await recordIssue(tq, product, v, unit, format, 'Link the fragrance')
    out.created.push({ sku, name, oil: oil || null })
  }
  return out
}

// The oil is registered for MUSE as used by this unit (what the register scripts do).
async function registerOil(tq, oilId, unit, commercialName, userId) {
  const sector = SECTOR_FOR_UNIT[unit]
  const reg = (await tq(`SELECT id, used_by, active FROM sa.fragrance_registrations WHERE product_id = $1 AND company = 'MUSE' FOR UPDATE`, [oilId])).rows[0]
  if (!reg) {
    await tq(`INSERT INTO sa.fragrance_registrations (product_id, company, commercial_name, used_by, active) VALUES ($1,'MUSE',$2,ARRAY[$3],true)`,
      [oilId, commercialName, sector])
  } else if (!(reg.used_by || []).includes(sector) || !reg.active) {
    // A retired registration (muse-oil-cleanup, 18 Dec 2026) comes back when a unit sells the oil again.
    await tq(`UPDATE sa.fragrance_registrations SET used_by = CASE WHEN $1 = ANY(COALESCE(used_by, '{}')) THEN used_by
        ELSE array_append(COALESCE(used_by, '{}'), $1) END, active = true, updated_at = NOW() WHERE id = $2`, [sector, reg.id])
  } else return
  await tq(`INSERT INTO sa.audit_log (user_id, action, entity_type, entity_id, entity_name, details) VALUES ($1,'fragrance_registered','product',$2,$3,$4)`,
    [userId, oilId, commercialName, JSON.stringify({ company: 'MUSE', used_by: sector, note: 'MUSE catalogue from Shopify' })])
}

async function fetchProduct(gid) {
  const d = await shopifyGraphQL(`query($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`, { id: gid })
  return d.product
}

// Every product in the three collections (the "Check the store now" button).
async function fetchAllProducts() {
  const all = []
  for (const title of Object.keys(COLLECTIONS)) {
    const c = await shopifyGraphQL(`query($q: String!) { collections(first: 5, query: $q) { nodes { id title } } }`, { q: `title:'${title}'` })
    const col = c.collections.nodes.find((n) => n.title.trim() === title)
    if (!col) throw new Error(`Collection "${title}" not found on the store`)
    let after = null
    do {
      const d = await shopifyGraphQL(`query($id: ID!, $after: String) { collection(id: $id) { products(first: 25, after: $after) {
        pageInfo { hasNextPage endCursor } nodes { ${PRODUCT_FIELDS} } } } }`, { id: col.id, after })
      const page = d.collection.products
      for (const p of page.nodes) if (!all.some((x) => x.id === p.id)) all.push(p)
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
    } while (after)
  }
  return all
}

// One product, in its own transaction (webhook path).
async function syncProductById(gid, opts) {
  const product = await fetchProduct(gid)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    let out
    if (!product) {
      // Deleted on the store: archive, never delete — the history stays.
      const r = await client.query(`UPDATE products SET archived = true WHERE shopify_product_id = $1 AND NOT archived RETURNING id, sku`, [idNum(gid)])
      await client.query(`DELETE FROM muse_shopify_pending WHERE shopify_product_id = $1`, [gid])
      out = { archived: r.rows.map((x) => x.sku) }
    } else out = await syncProduct((t, p) => client.query(t, p), product, opts)
    await client.query('COMMIT')
    return out
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally { client.release() }
}

// The whole store, one transaction; dryRun rolls back (used by the button's preview and the release check).
async function syncAll({ dryRun = false, userId = null, products = null } = {}) {
  const list = products || await fetchAllProducts()
  const client = await pool.connect()
  const total = { products: list.length, created: [], updated: [], issues: [], unchanged: 0 }
  try {
    await client.query('BEGIN')
    const tq = (t, p) => client.query(t, p)
    for (const p of list) {
      const r = await syncProduct(tq, p, { userId })
      total.created.push(...r.created); total.updated.push(...r.updated); total.issues.push(...r.issues); total.unchanged += r.unchanged
    }
    // "Day zero" (owner, 7 Dec 2026): the platform's MUSE catalogue is the store's.
    // A Library / Atelier / Archive product whose SKU the store no longer has is
    // archived — never deleted, its history stays. One that still holds finished
    // stock is not archived: it is listed, because those units are real.
    const onStore = list.flatMap((p) => p.variants.nodes.map((v) => (v.sku || '').trim())).filter(Boolean)
    total.archived = []
    const gone = (await tq(`SELECT id, sku, name, current_stock FROM products
                             WHERE segment = 'MUSE' AND NOT is_master AND category = 'FINISHED_GOOD' AND NOT COALESCE(archived,false)
                               AND business_unit IN ('library','atelier','archive') AND NOT (COALESCE(sku,'') = ANY($1))`, [onStore])).rows
    // A store read that came back short (a renamed collection, an API hiccup) must
    // not empty the catalogue: past a handful, nothing is archived and it is said.
    if (gone.length > 25) {
      total.issues.push({ title: `${gone.length} platform products`, reason: 'not found on the store — too many to archive automatically, nothing archived; check the store collections' })
      gone.length = 0
    }
    for (const g of gone) {
      if (Number(g.current_stock) !== 0) {
        total.issues.push({ title: g.name, sku: g.sku, reason: `not on the store but holds ${Number(g.current_stock)} unit(s) — left active` })
        continue
      }
      await tq(`UPDATE products SET archived = true WHERE id = $1`, [g.id])
      await tq(`INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details) VALUES ($1,'muse_shopify_product_archived','product',$2,$3,$4)`,
        [userId, g.id, g.sku || g.name, JSON.stringify({ reason: 'not on the MUSE store (day zero / full store read)' })])
      total.archived.push({ sku: g.sku, name: g.name })
    }
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT')
    return total
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally { client.release() }
}

// The panel's two links.
async function linkFragrance(tq, { shopifyProductId, oilId, userId }) {
  const oil = (await tq(`SELECT id, "productCode" AS code, name, status, exclusivity FROM sa.products WHERE id = $1 AND category = 'OILS'`, [oilId])).rows[0]
  if (!oil) throw Object.assign(new Error('That oil does not exist'), { status: 400 })
  if ((oil.status || 'active') !== 'active') throw Object.assign(new Error(`${oil.code} is not active`), { status: 400 })
  if (!canUseOil(oil.exclusivity, 'MUSE')) throw Object.assign(new Error(`${oil.code} is reserved for ${oil.exclusivity} and cannot be sold as MUSE`), { status: 400 })
  const rows = (await tq(`UPDATE products SET oil_id = $1 WHERE shopify_product_id = $2 AND oil_id IS NULL AND NOT is_master RETURNING id, sku, name, business_unit`,
    [oilId, idNum(shopifyProductId)])).rows
  if (!rows.length) throw Object.assign(new Error('Nothing waiting for a fragrance on that product'), { status: 404 })
  for (const r of rows) {
    await tq(`INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details) VALUES ($1,'muse_fragrance_linked','product',$2,$3,$4)`,
      [userId, r.id, r.sku, JSON.stringify({ oil_id: oilId, oil: oil.code, shopify_product_id: shopifyProductId })])
    await tq(`DELETE FROM muse_shopify_pending WHERE sku = $1 AND reason = 'Link the fragrance'`, [r.sku])
  }
  await registerOil(tq, oilId, rows[0].business_unit, rows[0].name.split(' — ').pop(), userId)
  return rows
}

async function linkFormat(tq, { collection, formatName, masterId, userId }) {
  const m = (await tq(`SELECT id, product_code, business_unit FROM products WHERE id = $1 AND is_master AND segment = 'MUSE'`, [masterId])).rows[0]
  if (!m) throw Object.assign(new Error('That is not a MUSE format'), { status: 400 })
  if (m.business_unit && m.business_unit !== collection) throw Object.assign(new Error(`${m.product_code} belongs to ${m.business_unit}, not ${collection}`), { status: 400 })
  await tq(`INSERT INTO muse_format_map (collection, format_name, master_product_id) VALUES ($1,$2,$3)
            ON CONFLICT (collection, format_name) DO UPDATE SET master_product_id = EXCLUDED.master_product_id`, [collection, formatName, masterId])
  await tq(`INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details) VALUES ($1,'muse_format_linked','product',$2,$3,$4)`,
    [userId, masterId, m.product_code, JSON.stringify({ collection, format_name: formatName })])
}

module.exports = { isIgnoredProduct, syncProduct, syncProductById, syncAll, fetchAllProducts, linkFragrance, linkFormat, variantFormat, libraryNumber, codeSuffix }

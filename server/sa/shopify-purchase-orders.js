// Reads supplier purchase orders raised in Shopify. READ-ONLY, always.
//
// WHY THIS FILE (2026-09-18/21). Ordering moves to Shopify for the Fragrance
// Library. The full decision record, including everything that was tested live
// and everything that turned out to be wrong, is in
// PRD_SHOPIFY_PO_INTEGRATION.md. Three things from it that this file depends on:
//
//   1. Read `inventoryPurchaseOrders`, NOT `inventoryTransfers`. The September
//      plan used transfers because the purchase-order API was blocked by a
//      shop-level feature preview. That block is gone. Reading the PO gives its
//      real number — the one Payal sees — which transfers never did.
//   2. `unstable` is the only version carrying this field. It can change without
//      notice, so every failure here is caught and reported as "could not reach
//      Shopify". A screen that shows nothing is recoverable; a screen that shows
//      a stale list as current is not.
//   3. A purchase order carries no "received" anywhere. Receiving stays in the
//      platform. This file never looks for it.
//
// API quirks, each of which cost a round trip to find:
//   - No `sortKey`, no `reverse`. Results are oldest-first, so the newest PO is
//     on the LAST page. `first: 250` alone silently misses it.
//   - `origin` is an InventorySupplierSnapshot whose only field is supplierName.
//   - Line items expose `totalQuantity`, not `quantity`.

import { destinationByName } from '../../shared/sectors.js';

const API_VERSION = 'unstable';

// The destination names the company (owner, 29–30 Oct, shared/sectors.js
// PO_DESTINATIONS): SA Warehouse, SA Custom Orders (MUSE The Atelier) and MUSE.
// Until then only SA Warehouse was read, so a PO into any other location was
// invisible. Every destination is read now, and one the table does not know
// (a fourth location, a rename) is shown with its error instead of hidden.
// #PO250 and #PO251 (Print Express labels into "SA Custom Orders") show under
// MUSE The Atelier: their lines are not oil, so nothing can be accepted and no
// stock is expected from them.

// Shopify NEVER closes a purchase order. #PO76 was raised in July 2025, was
// delivered long ago, and still reads ORDERED today — so "ORDERED" means "was
// placed", not "is still coming". Reading the whole store surfaced 94 of them,
// almost all history. Found on the first real run, 2026-09-21, which is what
// delivery 1 existed to find.
//
// The cut-off is the honest filter: this integration begins when ordering moves
// to Shopify, and everything raised before that belongs to the old process,
// which is being closed by hand. Set SA_SHOPIFY_PO_SINCE to move it.
const SINCE = process.env.SA_SHOPIFY_PO_SINCE || '2026-09-18';

// Shopify timestamps are UTC; the cut-off is a date a person picked in Sydney.
// Comparing them raw drops every order raised before about 10am on the cut-off
// day, because its UTC date is the day before. The same mistake cost the History
// report a day of movements in September.
const sydneyDate = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });

// Volume behind each sellable variant prefix, in mL. An unknown prefix is an
// unmatched line, never a guess — the quantity is what becomes stock.
const VARIANT_ML = { SA_CA: 400, SA_HF: 500, SA_CDIFF: 700, SA_1L: 1000, SA_PRO: 1000 };

const QUERY = `
  query POs($after: String) {
    inventoryPurchaseOrders(first: 250, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id name status dateCreated orderedAt archivedAt
        origin { supplierName }
        destination { name }
        transfers(first: 50) { pageInfo { hasNextPage } nodes { name status } }
        lineItems(first: 250) {
          pageInfo { hasNextPage }
          nodes {
            id totalQuantity supplierSku
            unitCost { amount }
            inventoryItem { id variant { sku title } }
          }
        }
      }
    }
  }`;

async function shopifyGraphQL(query, variables) {
  const shop = process.env.SA_SHOPIFY_SHOP_DOMAIN || process.env.SA_SHOPIFY_STORE_NAME;
  const token = process.env.SA_SHOPIFY_ACCESS_TOKEN;
  if (!shop || !token) throw new Error('Shopify credentials are not configured');
  const host = shop.includes('.myshopify.com') ? shop : `${shop}.myshopify.com`;
  // A hung request must not hold anything open. Without this a slow Shopify
  // could pin a database client for as long as it liked, and the pool is ten.
  const res = await fetch(`https://${host}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json();
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join(' | '));
  if (!body.data) throw new Error(`Shopify returned no data (HTTP ${res.status})`);
  return body.data;
}

/** Every purchase order in the store, oldest first. Pages, because the newest is last. */
async function fetchAllPurchaseOrders() {
  const all = [];
  let after = null;
  // A ceiling rather than `while (true)`, but hitting it THROWS. Returning a
  // truncated list would be far worse than failing: results are oldest-first, so
  // the newest orders would be the ones lost — and because their line ids would
  // then be missing from what the store is believed to hold, real pending orders
  // would be reported as deleted in Shopify, with a Remove button next to them.
  // A page that says it could not read is recoverable; one that invites deleting
  // live orders is not.
  for (let page = 0; page < 10; page++) {
    const data = await shopifyGraphQL(QUERY, { after });
    const conn = data.inventoryPurchaseOrders;
    all.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) return all;
    after = conn.pageInfo.endCursor;
  }
  throw new Error('More purchase orders than this can page through (2,500+). Raise the limit before trusting this screen.');
}

const RECEIPTS = `
  query Receipts($id: ID!) {
    node(id: $id) {
      ... on InventoryPurchaseOrder {
        transfers(first: 5) {
          pageInfo { hasNextPage }
          nodes {
            name
            shipments(first: 10) {
              pageInfo { hasNextPage }
              nodes {
                name dateReceived
                lineItems(first: 100) { pageInfo { hasNextPage } nodes { acceptedQuantity inventoryItem { id } } }
              }
            }
          }
        }
      }
    }
  }`;

/**
 * What Shopify says was RECEIVED on one purchase order: inventoryItemId →
 * { accepted, shipments }, accepted in Shopify units (bottles for an oil).
 * Receiving happens on the order's transfers, one shipment at a time, and a
 * shipment names the item, not the PO line (verified 15 Dec 2026 on #PO320).
 * Rejected units are not stock and are not counted.
 *
 * One order per call: the whole store in one query costs over 1000, the
 * limit; one order costs 264 of a bucket of 2000 that refills at 100 a
 * second. A list cut short THROWS: a missing shipment would read as "not
 * received" and a missing line as zero, both silently wrong.
 */
async function readReceipts(poGid) {
  const node = (await shopifyGraphQL(RECEIPTS, { id: poGid })).node;
  if (!node) throw new Error(`Purchase order ${poGid} is not in Shopify`);
  const byItem = new Map();
  if (node.transfers.pageInfo.hasNextPage) throw new Error(`${poGid} has more transfers than can be read at once`);
  for (const t of node.transfers.nodes) {
    if (t.shipments.pageInfo.hasNextPage) throw new Error(`${t.name} has more shipments than can be read at once`);
    for (const sh of t.shipments.nodes) {
      if (sh.lineItems.pageInfo.hasNextPage) throw new Error(`${sh.name} has more lines than can be read at once`);
      for (const l of sh.lineItems.nodes) {
        const id = l.inventoryItem?.id;
        if (!id || !(l.acceptedQuantity > 0)) continue;
        const r = byItem.get(id) || { accepted: 0, shipments: [] };
        r.accepted += l.acceptedQuantity;
        r.shipments.push(sh.name);
        byItem.set(id, r);
      }
    }
  }
  return byItem;
}

/**
 * Resolve a Shopify line to a platform product and a quantity in the product's
 * own unit.
 *
 * Returns { product, ml, reason }. `reason` is set when it could NOT be
 * resolved, and the caller must show the line rather than drop it. Real codes
 * already seen in this store: SA_1L_068 (a zero short), SA_1L_000, SA_0001, and
 * lines carrying no code at all. Silently skipping those is the same fault that
 * let SA_1L_157 sell 30 litres against SA_1L_00157 without debiting anything.
 */
function resolveLine(line, productsBySku, oilsBySupplierCode = new Map()) {
  const sku = line.inventoryItem?.variant?.sku?.trim();
  if (!sku) return { reason: 'the line carries no product code' };

  const product = productsBySku.get(sku);
  if (!product) {
    const p = PURCHASE_SKU.exec(sku);
    if (p) return resolvePurchaseSku(sku, p, line, oilsBySupplierCode);
    return { sku, reason: `no active product carries the code ${sku}` };
  }

  const qty = Number(line.totalQuantity);
  const prefix = Object.keys(VARIANT_ML).find((p) => sku.startsWith(`${p}_`));
  if (prefix || product.category === 'OILS') {
    if (!prefix) return { sku, product, reason: `${sku} is not a known bottle size` };
    if (!Number.isFinite(qty) || qty <= 0) return { sku, product, reason: `quantity reads "${line.totalQuantity}"` };
    return { sku, product, qty: qty * VARIANT_ML[prefix], perUnit: VARIANT_ML[prefix], bottles: qty, bottleMl: VARIANT_ML[prefix] };
  }

  // Machines, spare parts, raw materials (H4 D1): by the rule a sale of the
  // same code uses, so one SKU means one quantity everywhere. A raw material
  // kept in mL or g has no safe default — 400 of a "20L PAIL" could be 400
  // litres or 400 pails — so it waits for its multiplier rather than guessing.
  if (!Number.isFinite(qty) || qty <= 0) return { sku, product, reason: `quantity reads "${line.totalQuantity}"` };
  const per = unitsPerShopifyUnit(product, sku);
  if (!per) return { sku, product, reason: `how much one ${sku} is, in ${product.unit}, is not set: add its multiplier on the product` };
  return { sku, product, qty: qty * per, perUnit: per };
}

// A purchasing code, <SUPPLIERCODE>_<COMPANY>[_<COLLECTION><n>] (owner, 15 Dec
// 2026): FIA261600_MUSE_ARC00001 is FIA's oil FIA261600, for MUSE, The Archive.
// Purchase-only, never sold. It names the oil by the supplier's code, so it is
// matched on the Library oil carrying that supplier code, and its quantity is
// LITRES. The collection says which MUSE stock it goes into; with none, the
// order's own stock.
export const PURCHASE_SKU = /^([A-Z]{2,}\d+)_(SA|MUSE)(?:_([A-Z]+)\d*)?$/i;
const COLLECTION_STOCK = { ARC: 'MUSE_ARCHIVE', LIB: 'MUSE_LIBRARY', ATE: 'MUSE_ATELIER' };
export const supplierCodeKey = (s) => String(s || '').trim().toUpperCase();

function resolvePurchaseSku(sku, [, code, companyRaw, collection], line, oilsBySupplierCode) {
  const company = companyRaw.toUpperCase();
  const stock = collection ? COLLECTION_STOCK[collection.toUpperCase()] : null;
  if (collection && !stock) return { sku, reason: `${sku}: "${collection}" is not a known collection (ARC, LIB, ATE)` };
  if (stock && company !== 'MUSE') return { sku, reason: `${sku}: a collection is MUSE's, but the code says ${company}` };
  const found = oilsBySupplierCode.get(supplierCodeKey(code)) || [];
  if (!found.length) return { sku, reason: `no active oil in the Library has the supplier code ${code}: add it there first` };
  if (found.length > 1) return { sku, reason: `${found.length} oils have the supplier code ${code} (${found.map((x) => x.productCode).join(', ')}): keep it on one` };
  const product = found[0];
  if (product.unit !== 'mL') return { sku, product, reason: `${product.name} is kept in ${product.unit}, not mL` };
  const litres = Number(line.totalQuantity);
  if (!Number.isFinite(litres) || litres <= 0) return { sku, product, reason: `quantity reads "${line.totalQuantity}"` };
  return { sku, product, qty: litres * 1000, perUnit: 1000, litres, company, stock };
}

// The sale's rule (server/sa/index.js, Shopify fulfilment): a machine or a
// scented product is one each; a product counted in units takes the SKU's
// multiplier, else its units per box, else 1; anything else only its multiplier.
function unitsPerShopifyUnit(product, sku) {
  if (['SCENT_MACHINES', 'MACHINES_SPARES', 'SA_SCENTED_PRODUCTS'].includes(product.category)) return 1;
  const m = Number((product.skuMultipliers || {})[sku]);
  if (product.unit === 'units') return m > 0 ? Math.trunc(m) : (parseInt(product.unitPerBox, 10) || 1);
  return m > 0 ? m : null;
}

/**
 * What Shopify says is on order, mapped onto platform products.
 *
 * `products` is the SA catalogue loaded by the caller, or a promise of it —
 * this file does not touch the database. Shopify is asked first and the
 * catalogue awaited while it answers: Shopify's ~2 s is most of the wait for
 * the Purchase Orders screen (measured 7 Nov 2026: 299 orders, two pages).
 */
async function readIncomingPurchaseOrders(productsOrPromise) {
  const rawRead = fetchAllPurchaseOrders();
  rawRead.catch(() => {}); // handled below; this only stops an early catalogue failure leaving it unhandled
  const products = await productsOrPromise;
  // Keyed on the SKU VALUE, the same way a sale is matched, so the two can never
  // disagree about what a code means.
  // A multiplier's key is a code too, as for a sale.
  const bySku = new Map();
  const bySupplierCode = new Map();
  for (const p of products) {
    if (p.status === 'inactive') continue;
    for (const value of [...Object.values(p.shopifySkus || {}), ...Object.keys(p.skuMultipliers || {})]) {
      if (value) bySku.set(String(value).trim(), p);
    }
    if (p.category === 'OILS') {
      const codes = new Set([p.supplier_code, ...String(p.other_supplier_codes || '').split(',')].map(supplierCodeKey).filter(Boolean));
      for (const k of codes) bySupplierCode.set(k, [...(bySupplierCode.get(k) || []), p]);
    }
  }

  const raw = await rawRead;

  const orders = [];
  for (const po of raw) {
    // A draft is not a commitment. Four existed on 18 September.
    if (po.status !== 'ORDERED') continue;
    if (po.archivedAt) continue;
    const destination = po.destination?.name || '';
    if (sydneyDate(po.dateCreated) < SINCE) continue;
    const dest = destinationByName(destination);

    const lines = po.lineItems.nodes.map((l) => {
      const r = resolveLine(l, bySku, bySupplierCode);
      return {
        lineId: l.id,
        inventoryItemId: l.inventoryItem?.id || null, // what a Shopify receipt names: its shipments carry the item, not the line
        sku: r.sku || null,
        supplierSku: l.supplierSku || null,
        title: l.inventoryItem?.variant?.title || null,
        quantity: Number(l.totalQuantity) || 0,
        unitCost: l.unitCost?.amount != null ? Number(l.unitCost.amount) : null,
        matched: !r.reason,
        reason: r.reason || null,
        productId: r.product?.id ?? null, // the window that receives the line needs it
        productCode: r.product?.productCode || null,
        productName: r.product?.name || null,
        currentStock: r.product ? Number(r.product.currentStock) : null,
        unit: r.product?.unit || null,
        category: r.product?.category || null,
        isOil: r.bottleMl != null || r.litres != null,
        litres: r.litres ?? null,     // a purchasing code: quantity in litres
        company: r.company || null,   // the company its code names
        stock: r.stock || null,       // the MUSE stock its collection names
        // In the product's own unit: mL for an oil, units (or its multiplier's unit) otherwise.
        incomingQty: r.qty ?? null,
        perUnit: r.perUnit ?? null,
        incomingMl: r.bottleMl != null ? r.qty : null,
        bottles: r.bottles ?? null,
        bottleMl: r.bottleMl ?? null,
      };
    });

    orders.push({
      origin: 'shopify',
      shopifyId: po.id,          // the gid — what an acceptance is keyed on, never the number
      number: po.name,           // '#PO253' — the number Payal sees
      status: po.status,
      supplier: po.origin?.supplierName || null,
      destination,
      // The company stock the order is for, or null with the reason (P6).
      destinationStock: dest?.stock || null,
      destinationLabel: dest?.label || null,
      destinationError: dest ? null
        : `The destination "${destination || '(none)'}" is not linked to a company. Nothing on it can be accepted until an admin links it.`,
      dateCreated: po.dateCreated,
      dateCreatedLocal: sydneyDate(po.dateCreated),
      orderedAt: po.orderedAt,
      transfers: po.transfers.nodes.map((t) => `${t.name} (${t.status})`),
      // The closest thing Shopify gives to "it arrived". A transfer that is
      // TRANSFERRED was received there; the platform still records arrival
      // itself, but a person reading the screen should know.
      // Only when the whole list was read. With a truncated one, five
      // TRANSFERRED out of six would read as "received in Shopify" when it is
      // not — a claim worth nothing unless it is certain.
      arrivedInShopify: !po.transfers.pageInfo?.hasNextPage
        && po.transfers.nodes.length > 0
        && po.transfers.nodes.every((t) => t.status === 'TRANSFERRED'),
      lines,
      unmatchedCount: lines.filter((l) => !l.matched).length,
    });
  }

  // Newest first for a person reading the screen; the API gives oldest first.
  orders.sort((a, b) => String(b.dateCreated).localeCompare(String(a.dateCreated)));

  // Every line id the store still has, across ALL purchase orders — before the
  // cut-off and the destination filter are applied. It is how the caller tells
  // "this order was deleted in Shopify" from "this order is simply not shown
  // here". A deleted purchase order vanishes from the API completely (verified
  // 2026-09-21), so absence is the only signal there is, and it must not be
  // confused with being filtered out.
  // Only orders that are STILL live count. An order archived, or put back to
  // draft, keeps its line ids but is no longer something to expect — without
  // this it would be neither shown on the page nor flagged, while the platform
  // went on counting the oil as on its way.
  const live = raw.filter((po) => po.status === 'ORDERED' && !po.archivedAt);
  // A truncated line list would make the lines past the limit look deleted.
  const truncated = live.find((po) => po.lineItems.pageInfo?.hasNextPage);
  if (truncated) {
    throw new Error(`${truncated.name} has more lines than can be read at once. Raise the limit before trusting this screen.`);
  }
  const liveLineIds = new Set(live.flatMap((po) => po.lineItems.nodes.map((l) => l.id)));

  // Drafts are not commitments, so nothing on them is accepted. But a draft
  // left behind once the goods were ordered is how #PO327 and #PO328 sat for
  // three weeks while their oil arrived (15 Dec 2026). Shown, never tracked.
  const drafts = raw
    .filter((po) => po.status === 'DRAFT' && !po.archivedAt && sydneyDate(po.dateCreated) >= SINCE)
    .map((po) => ({ number: po.name, supplier: po.origin?.supplierName || null, destination: po.destination?.name || null,
      dateCreatedLocal: sydneyDate(po.dateCreated), lineCount: po.lineItems.nodes.length }))
    .sort((a, b) => b.dateCreatedLocal.localeCompare(a.dateCreatedLocal));

  return { orders, liveLineIds, drafts };
}

/**
 * What a purchase-order line costs per product unit, ex GST — per mL for an oil
 * (Shopify's "cost per item" is per bottle), per unit otherwise: pass the
 * line's `perUnit`. Shopify sends 0, not empty, for a line nobody priced — that
 * is "No price on the PO" (null), never $0 (PRD_STAGE_1_FRAGRANCE_LIBRARY.md S8).
 */
const costPerMl = (unitCost, perUnit) => (unitCost > 0 && perUnit > 0 ? unitCost / perUnit : null);

export { readIncomingPurchaseOrders, readReceipts, resolveLine, costPerMl, VARIANT_ML, API_VERSION, SINCE };

// H4 — Purchase Orders, one place for every order (PRD_H4_PURCHASE_ORDERS.md,
// owner 2–5 Nov 2026).
//
// Every new order is raised in Shopify (D3, owner 5 Nov: "não vai ser
// permitido, tudo deverá ser feito através do Shopify"). This file reads those
// orders against what the platform holds and puts both in one list. It accepts
// the clean lines by itself (R7, D6) and works out when an order has finished
// on both sides (R8, D7). It also owns the two acts H4 adds: correcting a
// receipt (R4) and cancelling a line with its reason (R5).
//
// Receiving stays where it was, in POST /purchase-orders/:poId/receive in
// index.js. H4 changes where things are done, not what they do to stock (R1).
import express from 'express';
import { saPool as pool } from '../db.js';
import { readIncomingPurchaseOrders, readReceipts, costPerMl, VARIANT_ML, PURCHASE_SKU } from './shopify-purchase-orders.js';
import { registrationsByProduct, recordMovement, recordRefusal, errorBody, qtyText, balancesAfterCommit, requireRegistered } from './sectors.js';
import { companyOf, sectorLabel, destinationByStock, SECTOR_KEYS, PO_DESTINATIONS } from '../../shared/sectors.js';
import { withinWarehouseHours } from '../../shared/warehouse-hours.js';

export const router = express.Router();

const isAdmin = (req) => ['admin', 'root'].includes(req.user?.role);
const bad = (msg, extra) => Object.assign(new Error(msg), { status: 400, ...extra });
const json = (v) => {
  if (v == null) return {};
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v) || {}; } catch { return {}; }
};
const sydneyDate = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
// The digits of a PO number, so "#PO283", "PO283" and "po283" are one order.
// "PO" must start a word, so "SUPPO12" is not PO 12 (code review, 5 Nov; the
// hand-typed numbers in the data are "PO283" and "po283", both still matched).
export const poDigits = (s) => (String(s || '').match(/(?<![A-Za-z])PO\s*-?\s*(\d+)/i) || [])[1] || null;
export const AUTO_BY = 'Automatic (Shopify)';

export async function migratePurchaseOrders() {
  // Cancel and close short keep the row and say why (R5): nothing is deleted.
  await pool.query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT`);
  await pool.query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS cancelled_by TEXT`);
  await pool.query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS closed_short BOOLEAN NOT NULL DEFAULT false`);
  await pool.query(`ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS closed_short_reason TEXT`);
  // A receipt or a correction names its PO line, so a line's history never
  // depends on reading notes (R2). Older receipts are found by their note.
  await pool.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS purchase_order_id INTEGER`);
  // The same oil bought under another supplier code (MUSE purchasing codes, 18 Dec).
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS other_supplier_codes TEXT NOT NULL DEFAULT ''`);
  // The cut-off (R9) is the day this code first runs in a database. It is kept
  // in the database, so a restart or a redeploy never moves it.
  await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, set_at TIMESTAMPTZ DEFAULT NOW())`);
  await pool.query(`INSERT INTO app_settings (key, value) VALUES ('po_auto_accept_since', $1) ON CONFLICT (key) DO NOTHING`,
    [sydneyDate(Date.now())]);
  // Receiving from Shopify (15 Dec 2026): what Shopify had received at the
  // switch (baseline, never stock) and what it showed on the last read.
  await pool.query(`CREATE TABLE IF NOT EXISTS po_shopify_receipts (
    po_gid TEXT NOT NULL, inventory_item_id TEXT NOT NULL,
    baseline INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (po_gid, inventory_item_id))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS po_shopify_receipt_orders (
    po_gid TEXT PRIMARY KEY, read_after_arrival BOOLEAN NOT NULL DEFAULT false, updated_at TIMESTAMPTZ DEFAULT NOW())`);
}

async function autoAcceptSince() {
  return (await pool.query(`SELECT value FROM app_settings WHERE key = 'po_auto_accept_since'`)).rows[0]?.value
    || sydneyDate(Date.now());
}

export async function loadProducts() {
  return (await pool.query(
    `SELECT id, "productCode", name, "currentStock", unit, "shopifySkus", "skuMultipliers", "unitPerBox", status, category, supplier_code, other_supplier_codes
       FROM products WHERE status = 'active'`)).rows
    .map((r) => ({ ...r, shopifySkus: json(r.shopifySkus), skuMultipliers: json(r.skuMultipliers) }));
}

export async function loadRows(db = pool) {
  return (await db.query(`
    SELECT po.id, po.product_id, po.order_number, po.quantity::float AS q, po.quantity_received::float AS rec, po.status,
           po.closed_short, po.closed_short_reason, po.cancel_reason, po.cancelled_at, po.cancelled_by,
           po.supplier, po.notes, po.estimated_delivery_date AS eta, po.added_at, po.added_by, po.received_at, po.received_by,
           po.shopify_po_gid, po.shopify_line_id, po.shopify_missing_since, po.cost_per_unit::float AS cost, po.destination_stock,
           p.name AS product_name, p."productCode" AS product_code, p.unit, p.category, p."currentStock"::float AS current_stock
      FROM purchase_orders po JOIN products p ON p.id = po.product_id
     ORDER BY po.added_at`)).rows;
}

// ── Line and order states ────────────────────────────────────────────────

// Hand-typed orders by PO number and product. They block an automatic accept
// of the same oil (R7). On 4 Nov, #PO283 had Christmas (NEW) received as
// "po283" by hand, and its Shopify line was accepted on top of it.
function handTypedIndex(rows) {
  const map = new Map();
  for (const r of rows) {
    const digits = !r.shopify_line_id && r.status !== 'cancelled' && poDigits(r.order_number);
    if (!digits) continue;
    const key = `${digits}|${r.product_id}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(r);
  }
  return map;
}

/**
 * Why a Shopify line that nobody has accepted is waiting, or null when it is
 * clean. A person may accept a clean line by hand. The platform accepts it by
 * itself only on an order raised on or after the cut-off and not yet received
 * in Shopify (R7).
 */
export function holdOf(o, l, ctx) {
  // An unrecognised code still tells whether it is meant to be an oil bottle.
  const oil = l.isOil || l.category === 'OILS' || PURCHASE_SKU.test(l.sku || '')
    || Object.keys(VARIANT_ML).some((p) => (l.sku || '').startsWith(`${p}_`));
  if (!oil) {
    // Non-oil stock is SA's; MUSE's own components come in Stage 5 (O3). Lines
    // from before the cut-off are shown, never tracked (R9), so the old
    // labels, boxes and batteries do not all turn red at once.
    if (o.destinationStock && o.destinationStock !== 'SA') return { state: 'info', note: "MUSE's components are not tracked here yet" };
    if (o.dateCreatedLocal < ctx.since) return { state: 'info', note: 'Raised before Purchase Orders began tracking machines, spare parts and raw materials' };
  }
  if (!l.matched) return { state: 'unmatched', note: l.reason };
  if (!o.destinationStock) return { state: 'unknown_destination', note: o.destinationError };
  // A purchasing code names its company and stock: a MUSE Archive oil on an
  // order for SA is the mix the code exists to stop (owner, 15 Dec).
  if (l.company && l.company !== companyOf(o.destinationStock)) {
    return { state: 'unmatched', note: `${l.sku} is ${l.company}'s, but this order goes to ${o.destinationLabel || o.destination}` };
  }
  if (l.stock && !(destinationByStock(o.destinationStock)?.receiveInto || []).includes(l.stock)) {
    return { state: 'unmatched', note: `${l.sku} is for ${sectorLabel(l.stock)}, but this order goes to ${o.destinationLabel || o.destination}` };
  }
  const hand = ctx.handTyped.get(`${poDigits(o.number)}|${l.productId}`);
  if (hand) return { state: 'by_hand', note: `Typed by hand as ${hand.map((h) => h.order_number).join(', ')}`, hand };
  if (!oil) return null;
  const company = companyOf(o.destinationStock);
  if (ctx.regs.get(l.productId)?.[company]?.active !== true) {
    return { state: 'not_registered', note: `Not registered in ${company} Fragrances`, registerCompany: company };
  }
  return null;
}

const rowState = (r) => (r.status === 'cancelled' ? 'cancelled'
  : r.status === 'received' ? (r.closed_short ? 'closed_short' : 'received')
  : r.rec > 0 ? 'part' : 'on_order');

const rowFields = (r) => {
  const state = rowState(r);
  return {
    poId: r.id, state, ordered: r.q, received: r.rec, due: ['on_order', 'part'].includes(state) ? Math.max(0, r.q - r.rec) : 0,
    cost: r.cost, addedBy: r.added_by, addedAt: r.added_at, automatic: r.added_by === AUTO_BY,
    receivedAt: r.received_at, receivedBy: r.received_by, eta: r.eta,
    cancelReason: r.cancel_reason, cancelledAt: r.cancelled_at, cancelledBy: r.cancelled_by,
    closedShortReason: r.closed_short_reason, missingSince: r.shopify_missing_since, notes: r.notes,
  };
};

const fromRow = (r) => ({
  productId: r.product_id, productCode: r.product_code, productName: r.product_name, unit: r.unit,
  category: r.category, isOil: r.category === 'OILS', currentStock: r.current_stock, ...rowFields(r),
});

const DONE = new Set(['received', 'closed_short', 'cancelled', 'info']);
const OPEN = new Set(['on_order', 'part']);
const PERSON = new Set(['unmatched', 'not_registered', 'unknown_destination']);
const isDone = (l) => DONE.has(l.state) || (l.state === 'by_hand' && l.handDone);

/**
 * An order's status and alert (R8), from its lines and, for a Shopify order
 * still in Shopify's list, from its transfers:
 *   every line finished + Transferred         → closed
 *   Transferred, a line still to do           → alert record_here (🔴)
 *   every line finished, transfer not done    → status received, alert finish_in_shopify (🟡)
 * An order with nothing tracked here (old non-oil lines, MUSE components) raises
 * no alert (R9) and closes when Shopify has it Transferred. An order not in
 * Shopify's list (archived, deleted, from before the integration) or typed by
 * hand closes when its lines are finished.
 */
export function finishOrder(o) {
  const { lines } = o;
  const allDone = lines.length > 0 && lines.every(isDone);
  const tracked = lines.some((l) => l.state !== 'info');
  if (lines.length && lines.every((l) => l.state === 'cancelled')) return { ...o, status: 'cancelled', alert: null, attention: false };
  let status;
  if (!tracked) status = o.arrivedInShopify ? 'closed' : 'info';
  else if (allDone) status = o.origin === 'shopify' && o.inShopify && !o.arrivedInShopify ? 'received' : 'closed';
  else if (lines.some((l) => OPEN.has(l.state))) status = lines.some((l) => l.received > 0) ? 'part' : 'on_order';
  else status = 'waiting';

  let alert = null;
  if (tracked && o.origin === 'shopify' && o.inShopify) {
    if (o.arrivedInShopify && !allDone) alert = 'record_here';
    else if (allDone && !o.arrivedInShopify) alert = 'finish_in_shopify';
  }
  const needsPerson = lines.some((l) => PERSON.has(l.state) || l.changedInShopify
    || (l.state === 'waiting' && !l.autoReady) || (l.state === 'by_hand' && !l.handDone)
    || (l.missing && OPEN.has(l.state)));
  return { ...o, status, alert, attention: status !== 'closed' && (!!alert || needsPerson) };
}

/**
 * One list of every order (R2): Shopify's open orders, line by line against
 * what has been accepted, plus everything the platform holds that Shopify's
 * list does not show. That covers accepted lines of an order since archived or
 * deleted there, and every order typed by hand before H4. `read` is null when
 * Shopify could not be read: the platform's own rows still show.
 */
export function buildOrders({ read, rows, regs, since }) {
  const ctx = { regs, since, handTyped: handTypedIndex(rows) };
  const byLine = new Map(rows.filter((r) => r.shopify_line_id).map((r) => [r.shopify_line_id, r]));
  const used = new Set();
  const orders = [];

  for (const o of read?.orders || []) {
    const autoReady = o.dateCreatedLocal >= since && !o.arrivedInShopify;
    const lines = o.lines.map((l) => {
      const base = {
        lineId: l.lineId, sku: l.sku, supplierSku: l.supplierSku, title: l.title, shopifyQty: l.quantity, unitCost: l.unitCost,
        productId: l.productId, productCode: l.productCode, productName: l.productName, unit: l.unit, category: l.category,
        isOil: l.isOil, currentStock: l.currentStock, incomingQty: l.incomingQty, perUnit: l.perUnit,
        bottles: l.bottles, bottleMl: l.bottleMl,
      };
      const r = byLine.get(l.lineId);
      if (r) {
        used.add(r.id);
        // Not on a line a person already cancelled or closed short: it would sit
        // in "Needs attention" for good, and taking the figure would reopen it.
        const settled = ['cancelled', 'closed_short'].includes(rowState(r));
        return { ...base, ...rowFields(r), changedInShopify: !settled && l.matched && Math.abs(r.q - l.incomingQty) > 0.001 };
      }
      const hold = holdOf(o, l, ctx);
      return {
        ...base, state: hold ? hold.state : 'waiting', note: hold?.note || null, registerCompany: hold?.registerCompany,
        handDone: hold?.hand ? hold.hand.every((h) => h.status === 'received') : undefined,
        autoReady: !hold && autoReady, ordered: l.incomingQty, received: 0, due: 0,
      };
    });
    // Accepted here, then taken off the order in Shopify.
    for (const r of rows) {
      if (r.shopify_po_gid === o.shopifyId && !used.has(r.id)) { used.add(r.id); lines.push({ ...fromRow(r), missing: true }); }
    }
    orders.push(finishOrder({
      key: o.shopifyId, origin: 'shopify', inShopify: true, shopifyId: o.shopifyId, number: o.number, supplier: o.supplier,
      destination: o.destination, destinationStock: o.destinationStock, destinationLabel: o.destinationLabel,
      destinationError: o.destinationError, date: o.dateCreated, dateLocal: o.dateCreatedLocal,
      transfers: o.transfers, arrivedInShopify: o.arrivedInShopify, lines,
    }));
  }

  const groups = new Map();
  for (const r of rows) {
    if (used.has(r.id)) continue;
    const key = r.shopify_po_gid || `manual:${String(r.order_number).trim().toUpperCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const [key, rs] of groups) {
    const shopify = !!rs[0].shopify_po_gid;
    const stock = shopify ? rs[0].destination_stock || 'SA' : 'SA'; // a manual order is SA's (R3)
    orders.push(finishOrder({
      key, origin: shopify ? 'shopify' : 'manual', inShopify: false, shopifyId: rs[0].shopify_po_gid || null,
      number: rs[0].order_number, supplier: rs.find((r) => r.supplier)?.supplier || null,
      destinationStock: stock, destinationLabel: destinationByStock(stock)?.label || sectorLabel(stock),
      date: rs[0].added_at, dateLocal: sydneyDate(rs[0].added_at), transfers: [], arrivedInShopify: false,
      // Absent from a list Shopify did return: archived, deleted, or older than the integration.
      lines: rs.map((r) => ({ ...fromRow(r), missing: shopify && !!read })),
    }));
  }
  return orders.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

// ── Accepting ────────────────────────────────────────────────────────────

export async function insertAccepted(client, o, l, addedBy, createdBy) {
  const how = l.litres != null ? `${l.litres} L (${l.sku})` : l.isOil ? `${l.bottles} × ${l.bottleMl} mL`
    : `${l.quantity} × ${l.sku}${l.perUnit !== 1 ? ` (${l.perUnit} ${l.unit} each)` : ''}`;
  const r = await client.query(
    `INSERT INTO purchase_orders
       (product_id, order_number, quantity, supplier, notes, added_by, created_by,
        shopify_po_gid, shopify_line_id, cost_per_unit, destination_stock)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (shopify_line_id) WHERE shopify_line_id IS NOT NULL DO NOTHING
     RETURNING id`,
    // added_by is the label the screens show; created_by is the user id (null
    // for an automatic accept). cost_per_unit: per product unit, ex GST; a
    // Shopify cost of 0 is NULL, "No price on the PO", never $0 (S8).
    // destination_stock: whose it is (P6) — what the receipt may go into, and
    // whether it is SA's on order. A purchasing code's collection narrows it
    // to one MUSE stock (holdOf checked it is inside the order's).
    [l.productId, o.number, l.incomingQty, o.supplier || null, `From Shopify ${o.number} — ${how}`,
     addedBy, createdBy, o.shopifyId, l.lineId, costPerMl(l.unitCost, l.perUnit), l.stock || o.destinationStock]);
  return r.rows[0]?.id || null;
}

/**
 * R7: accept every clean line of an order raised on or after the cut-off and
 * not yet received in Shopify. It runs inside the read that the Purchase
 * Orders page and Demand Planning make (no background reading, D5). It is
 * idempotent: two reads at once insert each line once (the unique line id),
 * and the Activity row lists only what this read created.
 */
async function autoAccept(read, rows, regs, since, user) {
  const ctx = { regs, since, handTyped: handTypedIndex(rows) };
  const taken = new Set(rows.map((r) => r.shopify_line_id).filter(Boolean));
  const picks = [];
  for (const o of read.orders) {
    if (o.dateCreatedLocal < since || o.arrivedInShopify || !o.destinationStock) continue;
    for (const l of o.lines) if (!taken.has(l.lineId) && !holdOf(o, l, ctx)) picks.push({ o, l });
  }
  if (!picks.length) return [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = [];
    for (const { o, l } of picks) {
      const poId = await insertAccepted(client, o, l, AUTO_BY, null);
      if (poId) created.push({ poId, number: o.number, productCode: l.productCode, name: l.productName, quantity: l.incomingQty, unit: l.unit });
    }
    if (created.length) {
      await client.query(
        `INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details)
         VALUES (NULL, 'po_auto_accepted', 'purchase_order', NULL, $1, $2)`,
        [[...new Set(created.map((c) => c.number))].join(', '), JSON.stringify({ lines: created, openedBy: user?.name || null })]);
    }
    await client.query('COMMIT');
    return created;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Accepted, then deleted in Shopify. Without this the platform would go on
// counting that stock as on its way for ever, and nobody would see it. This is
// a read that writes, deliberately and idempotently: it records a fact it has
// just established, and clears it if the order comes back.
async function markMissing(read, rows) {
  const open = rows.filter((r) => r.shopify_line_id && ['pending', 'partial'].includes(r.status));
  const gone = open.filter((r) => !read.liveLineIds.has(r.shopify_line_id) && !r.shopify_missing_since).map((r) => r.id);
  const back = rows.filter((r) => r.shopify_line_id && r.shopify_missing_since && read.liveLineIds.has(r.shopify_line_id)).map((r) => r.id);
  if (gone.length) await pool.query(`UPDATE purchase_orders SET shopify_missing_since = NOW() WHERE id = ANY($1::int[])`, [gone]);
  if (back.length) await pool.query(`UPDATE purchase_orders SET shopify_missing_since = NULL WHERE id = ANY($1::int[])`, [back]);
}

// ── Receiving from Shopify (owner, 15 Dec 2026) ──────────────────────────
//
// Shopify is the truth from the order to the receipt: Payal receives in
// Shopify, and the platform takes the receipt from there. Three rules keep it
// from ever counting a litre twice or inventing one:
//
//   1. BASELINE. On the first run, what Shopify had already received on every
//      order is written down and never becomes stock. Before the switch the
//      platform was where receipts were recorded; those litres are in already.
//   2. DIFFERENCE. What comes in is what Shopify received since the baseline,
//      capped at what Shopify received minus what the platform already has on
//      the line (its receipts, and any typed by hand on the same order and oil).
//      #PO327: received here 250 L on 15 Dec; Shopify later 250 → 0 comes in.
//   3. NEVER DOWN. Shopify showing less than the platform is a warning for a
//      person, never a removal. More than the line still expects is a warning
//      too: a line never receives past its quantity.
//
// Per order, per Shopify item: a shipment names the item, not the PO line, so
// an order with the same oil on three lines (#PO325's Wild Lily) is one sum.

/**
 * The decision for one order's item, offline and pure (the regression runs it).
 *   accepted, baseline  Shopify units received now / at the baseline
 *   perUnit             product units per Shopify unit (1000 mL per 1 L bottle)
 *   rows                the accepted lines of this item: { id, q, rec, status, missing }
 *   handReceived        received by hand on the same order and oil, in product units
 *   arrived             Shopify has the order Transferred
 * Returns { allocations: [{ rowId, qty }], over, short } in product units.
 */
export function planReceipt({ accepted, baseline, perUnit, rows, handReceived = 0, arrived = false }) {
  const acc = accepted * perUnit;
  const base = baseline * perUnit;
  const here = rows.reduce((s, r) => s + (r.rec || 0), 0) + handReceived;
  const wanted = Math.min(acc - base, acc - here);
  const allocations = [];
  let left = wanted > 0.001 ? wanted : 0;
  for (const r of [...rows].sort((a, b) => a.id - b.id)) {
    if (left <= 0.001) break;
    if (!['pending', 'partial'].includes(r.status) || r.missing) continue;
    const due = r.q - (r.rec || 0);
    if (due <= 0.001) continue;
    const qty = Math.min(due, left);
    allocations.push({ rowId: r.id, qty });
    left -= qty;
  }
  return {
    allocations,
    over: left > 0.001 ? left : 0,
    // Only once Shopify has moved since the baseline: an old order's history
    // is not news.
    short: arrived && acc !== base && acc < here - 0.001 ? here - acc : 0,
  };
}

async function receivingSince() {
  return (await pool.query(`SELECT value FROM app_settings WHERE key = 'po_shopify_receiving_since'`)).rows[0]?.value || null;
}

/** The accepted rows of each order's Shopify item: `${gid}|${itemId}` → { line, rows }. */
function itemGroups(o, rows) {
  const byLine = new Map(rows.filter((r) => r.shopify_line_id).map((r) => [r.shopify_line_id, r]));
  const groups = new Map();
  for (const l of o.lines) {
    const r = byLine.get(l.lineId);
    if (!l.inventoryItemId || !r) continue;
    const key = `${o.shopifyId}|${l.inventoryItemId}`;
    if (!groups.has(key)) groups.set(key, { itemId: l.inventoryItemId, perUnit: l.perUnit, productId: r.product_id, rows: [] });
    groups.get(key).rows.push(r);
  }
  return groups;
}

const handReceivedFor = (hand, o, productId) =>
  (hand.get(`${poDigits(o.number)}|${productId}`) || []).reduce((s, r) => s + (Number(r.rec) || 0), 0);

/**
 * Take Shopify's receipts in. Runs inside every read (page, Demand Planning)
 * and every 15 minutes in warehouse hours. Returns what came in and the orders
 * that could not be read or received, for the screen.
 */
// readFn: the Shopify read; a test passes its own to stand in for a receipt.
export async function autoReceive(read, readFn = readReceipts) {
  const out = { received: [], failed: [] };
  const seeded = await receivingSince();
  const rows = await loadRows();
  const orderRecs = new Map((await pool.query(`SELECT po_gid, read_after_arrival FROM po_shopify_receipt_orders`)).rows.map((r) => [r.po_gid, r.read_after_arrival]));
  const checked = new Set([...orderRecs].filter(([, v]) => v).map(([k]) => k));
  const hasOpen = (o) => o.lines.some((l) => rows.some((r) => r.shopify_line_id === l.lineId && ['pending', 'partial'].includes(r.status)));
  // Orders with nothing in transit are not read: no transfer, or arrived and
  // read once since, with nothing open here. That keeps it to a few calls.
  const targets = read.orders.filter((o) => o.transfers.length > 0
    && (!seeded || !o.arrivedInShopify || hasOpen(o) || !checked.has(o.shopifyId)));

  // Four at a time: 4 × 264 stays inside Shopify's bucket of 2000, and the
  // reads overlap instead of queueing (9 in a row took 11 s on 15 Dec).
  const receipts = new Map();
  for (let i = 0; i < targets.length; i += 4) {
    await Promise.all(targets.slice(i, i + 4).map(async (o) => {
      try {
        receipts.set(o.shopifyId, await readFn(o.shopifyId));
      } catch (e) {
        out.failed.push({ number: o.number, error: `Could not read its receipts in Shopify: ${e.message}` });
      }
    }));
  }

  if (!seeded) {
    // Rule 1. One transaction, so a run that starts while this one is writing
    // either sees no setting (and seeds the same values) or every baseline.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const o of targets) {
        const got = receipts.get(o.shopifyId);
        if (!got) throw new Error(`${o.number} could not be read; the baseline waits for the next read`);
        for (const l of o.lines) {
          if (!l.inventoryItemId) continue;
          const n = got.get(l.inventoryItemId)?.accepted || 0;
          await client.query(
            `INSERT INTO po_shopify_receipts (po_gid, inventory_item_id, baseline, accepted) VALUES ($1,$2,$3,$3)
             ON CONFLICT (po_gid, inventory_item_id) DO NOTHING`, [o.shopifyId, l.inventoryItemId, n]);
        }
        await client.query(
          `INSERT INTO po_shopify_receipt_orders (po_gid, read_after_arrival) VALUES ($1,$2)
           ON CONFLICT (po_gid) DO NOTHING`, [o.shopifyId, o.arrivedInShopify]);
      }
      await client.query(`INSERT INTO app_settings (key, value) VALUES ('po_shopify_receiving_since', $1) ON CONFLICT (key) DO NOTHING`,
        [new Date().toISOString()]);
      await client.query(
        `INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details)
         VALUES (NULL, 'po_shopify_receiving_started', 'purchase_order', NULL, 'Shopify receiving', $1)`,
        [JSON.stringify({ orders: targets.length })]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      out.failed.push({ number: '—', error: `Receiving from Shopify could not start: ${e.message}` });
    } finally {
      client.release();
    }
    return out;
  }

  // Worked out first without a lock, from what was loaded above: most reads
  // have nothing to write, and then no transaction is opened at all.
  const pairs = new Map((await pool.query(`SELECT po_gid, inventory_item_id, baseline, accepted FROM po_shopify_receipts`)).rows
    .map((r) => [`${r.po_gid}|${r.inventory_item_id}`, { baseline: Number(r.baseline), accepted: Number(r.accepted) }]));
  const handAll = handTypedIndex(rows);
  const needsWrite = (o, got) => orderRecs.get(o.shopifyId) !== o.arrivedInShopify
    || [...itemGroups(o, rows)].some(([key, g]) => {
      const accepted = got.get(g.itemId)?.accepted || 0;
      const p = pairs.get(key);
      if (!p || p.accepted !== accepted) return true;
      return g.perUnit > 0 && planReceipt({
        accepted, baseline: p.baseline, perUnit: g.perUnit, arrived: o.arrivedInShopify,
        rows: g.rows.map((r) => ({ id: r.id, q: r.q, rec: r.rec, status: r.status, missing: !!r.shopify_missing_since })),
        handReceived: handReceivedFor(handAll, o, g.productId),
      }).allocations.length > 0;
    });

  for (const o of targets) {
    const got = receipts.get(o.shopifyId);
    if (!got || !needsWrite(o, got)) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Locked, then re-read: a second read running at the same moment waits
      // here and then sees what this one received (rule 2 holds under races).
      const ids = rows.filter((r) => r.shopify_po_gid === o.shopifyId).map((r) => r.id);
      if (ids.length) await client.query(`SELECT id FROM purchase_orders WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [ids]);
      const fresh = await loadRows(client);
      const hand = handTypedIndex(fresh);
      const base = new Map((await client.query(
        `SELECT inventory_item_id, baseline FROM po_shopify_receipts WHERE po_gid = $1`, [o.shopifyId])).rows
        .map((r) => [r.inventory_item_id, Number(r.baseline)]));
      const done = [];
      for (const g of [...itemGroups(o, fresh).values()].sort((a, b) => a.productId - b.productId)) {
        const accepted = got.get(g.itemId)?.accepted || 0;
        await client.query(
          `INSERT INTO po_shopify_receipts (po_gid, inventory_item_id, baseline, accepted) VALUES ($1,$2,0,$3)
           ON CONFLICT (po_gid, inventory_item_id) DO UPDATE SET accepted = EXCLUDED.accepted, updated_at = NOW()`,
          [o.shopifyId, g.itemId, accepted]);
        if (!(g.perUnit > 0)) continue;
        const plan = planReceipt({
          accepted, baseline: base.get(g.itemId) || 0, perUnit: g.perUnit, arrived: o.arrivedInShopify,
          rows: g.rows.map((r) => ({ id: r.id, q: r.q, rec: r.rec, status: r.status, missing: !!r.shopify_missing_since })),
          handReceived: handReceivedFor(hand, o, g.productId),
        });
        for (const a of plan.allocations) {
          const shipments = [...new Set(got.get(g.itemId)?.shipments || [])].join(', ');
          const r = await receiveLine(client, {
            poId: a.rowId, quantity: a.qty, receivedBy: AUTO_BY, notes: `Received in Shopify${shipments ? ` (${shipments})` : ''}`,
          });
          done.push({ number: o.number, productCode: r.product.productCode, name: r.product.name, quantity: a.qty, unit: r.product.unit });
        }
      }
      await client.query(
        `INSERT INTO po_shopify_receipt_orders (po_gid, read_after_arrival) VALUES ($1,$2)
         ON CONFLICT (po_gid) DO UPDATE SET read_after_arrival = EXCLUDED.read_after_arrival, updated_at = NOW()`,
        [o.shopifyId, o.arrivedInShopify]);
      await client.query('COMMIT');
      out.received.push(...done);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      // Not recorded as a refusal: it would be written again on every read.
      // The screen shows it on each read until someone puts it right.
      out.failed.push({ number: o.number, error: e.message });
    } finally {
      client.release();
    }
  }
  if (out.received.length) {
    console.log(`[shopify-receiving] ${out.received.length} line(s) received from Shopify: ${[...new Set(out.received.map((r) => r.number))].join(', ')}`);
  }
  return out;
}

/**
 * What Shopify and the platform disagree on, from what was last read
 * (po_shopify_receipts) — no Shopify call, so it shows on every read.
 */
export async function receiptWarnings(read, rows) {
  if (!read || !(await receivingSince())) return [];
  const pairs = new Map((await pool.query(`SELECT po_gid, inventory_item_id, baseline, accepted FROM po_shopify_receipts`)).rows
    .map((r) => [`${r.po_gid}|${r.inventory_item_id}`, { baseline: Number(r.baseline), accepted: Number(r.accepted) }]));
  const hand = handTypedIndex(rows);
  const out = [];
  for (const o of read.orders) {
    for (const [key, g] of itemGroups(o, rows)) {
      const p = pairs.get(key);
      if (!p || !(g.perUnit > 0)) continue;
      const plan = planReceipt({
        accepted: p.accepted, baseline: p.baseline, perUnit: g.perUnit, arrived: o.arrivedInShopify,
        rows: g.rows.map((r) => ({ id: r.id, q: r.q, rec: r.rec, status: r.status, missing: !!r.shopify_missing_since })),
        handReceived: handReceivedFor(hand, o, g.productId),
      });
      const name = g.rows[0].product_name;
      const unit = g.rows[0].unit;
      if (plan.short) out.push({ number: o.number, name, kind: 'short',
        text: `Shopify shows ${qtyText(p.accepted * g.perUnit, unit)} received; the platform has ${qtyText(p.accepted * g.perUnit + plan.short, unit)}. Check what really arrived.` });
      if (plan.over) out.push({ number: o.number, name, kind: 'over',
        text: `Shopify received ${qtyText(plan.over, unit)} more than this order still expects here. Check the quantity in Shopify.` });
    }
  }
  return out;
}

/**
 * The background read: every 15 minutes in warehouse hours, production only,
 * so a receipt in Shopify reaches the stock without anyone opening a page.
 * Inside the window the database is awake anyway (the keep-alive ping).
 */
export function startShopifyReceiving() {
  if (process.env.NODE_ENV !== 'production') return;
  setInterval(async () => {
    if (!withinWarehouseHours()) return;
    try {
      const { autoReceived } = await sync(null);
      for (const f of autoReceived.failed) console.error(`[shopify-receiving] ${f.number}: ${f.error}`);
    } catch (e) {
      console.error('[shopify-receiving] read failed:', e.message);
    }
  }, 15 * 60 * 1000);
}

/** Read Shopify, accept what is clean, flag what vanished. read is null when Shopify could not be read. */
async function sync(user) {
  // Shopify is read WHILE the database loads, not after (7 Nov 2026). A
  // database failure still fails the request, as before; a Shopify failure is
  // still reported as one, because the read's outcome is captured on its own.
  const products = loadProducts();
  const reading = readIncomingPurchaseOrders(products).then((r) => ({ r }), (e) => ({ e }));
  const [, regs, since] = await Promise.all([products, registrationsByProduct(), autoAcceptSince()]);
  const outcome = await reading;
  const read = outcome.r || null;
  const shopifyError = outcome.e ? outcome.e.message : null;
  let autoAccepted = [];
  let autoReceived = { received: [], failed: [] };
  if (read) {
    const rows = await loadRows();
    autoAccepted = await autoAccept(read, rows, regs, since, user);
    await markMissing(read, rows);
    autoReceived = await autoReceive(read);
  }
  return { read, regs, since, shopifyError, autoAccepted, autoReceived };
}

const notTechnician = (req, res) => {
  // The menu hides this from technicians; a menu is not a permission. Supplier
  // names, costs and stock positions are on it.
  if (req.user.role !== 'technician') return true;
  res.status(403).json({ error: 'Not available for technicians' });
  return false;
};

// ── GET /purchase-orders/overview — the Purchase Orders page.
router.get('/purchase-orders/overview', async (req, res) => {
  if (!notTechnician(req, res)) return;
  try {
    const { read, regs, since, shopifyError, autoAccepted, autoReceived } = await sync(req.user);
    const rows = await loadRows();
    const orders = buildOrders({ read, rows, regs, since });
    res.json({
      ok: !!read, error: shopifyError, readAt: new Date().toISOString(), autoAcceptSince: since, autoAccepted, orders,
      drafts: read?.drafts || [],
      autoReceived: autoReceived.received,
      receiptProblems: [...autoReceived.failed, ...await receiptWarnings(read, rows)],
      receivingSince: await receivingSince(),
      attention: orders.filter((o) => o.attention).length,
    });
  } catch (e) {
    console.error('Purchase orders overview failed:', e.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── POST /purchase-orders/sync — Demand Planning calls this as it opens, so
// an order raised in Shopify is on order there without anybody opening
// Purchase Orders first (R7). Same read, without building the list.
router.post('/purchase-orders/sync', async (req, res) => {
  if (!notTechnician(req, res)) return;
  try {
    const { read, shopifyError, autoAccepted } = await sync(req.user);
    res.json({ ok: !!read, error: shopifyError, autoAccepted: autoAccepted.length });
  } catch (e) {
    console.error('Purchase orders sync failed:', e.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── POST /shopify-purchase-orders/accept — a person accepts an order's clean lines.
// The quantities are re-read from Shopify inside this request. The screen's
// numbers are never trusted: a tab left open for an hour would otherwise be
// able to accept a quantity that no longer exists. The client is taken AFTER
// Shopify has answered: holding one across a network call to somebody else's
// server starves a pool of ten.
router.post('/shopify-purchase-orders/accept', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Only admin or root can accept a purchase order' });
  let client;
  try {
    const { shopifyId } = req.body || {};
    if (!shopifyId) return res.status(400).json({ error: 'shopifyId is required' });
    const [products, regs, since] = await Promise.all([loadProducts(), registrationsByProduct(), autoAcceptSince()]);
    const fresh = (await readIncomingPurchaseOrders(products)).orders.find((o) => o.shopifyId === shopifyId);
    // Deleted, archived or put back to draft between the screen loading and the
    // click: a deleted PO vanishes from the API entirely, so absence is the only signal.
    if (!fresh) return res.status(409).json({ error: 'That purchase order is no longer in Shopify. Read again.' });
    if (!fresh.destinationStock) return res.status(400).json({ error: fresh.destinationError });

    const rows = await loadRows();
    const taken = new Set(rows.map((r) => r.shopify_line_id).filter(Boolean));
    const ctx = { regs, since, handTyped: handTypedIndex(rows) };
    const open = fresh.lines.filter((l) => !taken.has(l.lineId));
    const usable = open.filter((l) => !holdOf(fresh, l, ctx));
    const held = open.filter((l) => holdOf(fresh, l, ctx))
      .map((l) => ({ sku: l.sku, name: l.productName, ...(({ state, note }) => ({ state, note }))(holdOf(fresh, l, ctx)) }));
    if (!usable.length) {
      return res.status(400).json({
        error: held.length ? `Nothing to accept: ${held.map((h) => `${h.name || h.sku} — ${h.note}`).join('; ')}.` : 'Every line is already accepted.',
        held,
      });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    const created = [];
    for (const l of usable) {
      if (await insertAccepted(client, fresh, l, req.user.name || 'shopify', req.user.id)) {
        created.push({ productCode: l.productCode, name: l.productName, quantity: l.incomingQty, unit: l.unit });
      }
    }
    await client.query(
      `INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details)
       VALUES ($1, 'shopify_po_accepted', 'purchase_order', NULL, $2, $3)`,
      [req.user.id, fresh.number, JSON.stringify({ shopifyId, supplier: fresh.supplier, lines: created,
        destination: fresh.destination, destinationStock: fresh.destinationStock, held })]);
    await client.query('COMMIT');
    res.json({ ok: true, number: fresh.number, accepted: created.length, alreadyAccepted: usable.length - created.length, held });
  } catch (e) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Shopify PO accept failed:', e.message);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    if (client) client.release();
  }
});

// ── PATCH /shopify-purchase-orders/line/:poId — take the quantity Shopify now
// says, for a line edited there after it was accepted here. It is its own small
// act rather than a re-accept: re-accepting would remove a row that may already
// be part-received, and lose the record of what arrived.
router.patch('/shopify-purchase-orders/line/:poId', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Only admin or root can change an accepted quantity' });
  try {
    const row = (await pool.query(
      `SELECT po.id, po.shopify_line_id, po.quantity::float q, po.quantity_received::float rec, po.order_number, p.unit,
              po.status, po.closed_short
         FROM purchase_orders po JOIN products p ON p.id = po.product_id
        WHERE po.id = $1 AND po.shopify_line_id IS NOT NULL`, [req.params.poId])).rows[0];
    if (!row) return res.status(404).json({ error: 'Not an accepted Shopify purchase order' });
    // A person cancelled or closed this line here, with a reason. A later edit in
    // Shopify must not quietly reopen it (code review, 5 Nov 2026).
    if (row.status === 'cancelled' || row.closed_short) {
      return res.status(409).json({ error: `This line was ${row.status === 'cancelled' ? 'cancelled' : 'closed short'} here. A change in Shopify does not reopen it.` });
    }
    const { orders } = await readIncomingPurchaseOrders(await loadProducts());
    const line = orders.flatMap((o) => o.lines).find((l) => l.lineId === row.shopify_line_id);
    if (!line) return res.status(409).json({ error: 'That line is no longer in Shopify. Cancel it instead.' });
    if (!line.matched) return res.status(400).json({ error: line.reason });
    // Never below what has already physically arrived: that stock is on the
    // shelf and recorded, and a purchase order cannot un-receive it.
    if (line.incomingQty < row.rec - 0.001) {
      return res.status(400).json({
        error: `Shopify now says ${qtyText(line.incomingQty, row.unit)}, but ${qtyText(row.rec, row.unit)} has already been received. Fix it in Shopify, or correct the receipt.`,
      });
    }
    const status = line.incomingQty <= row.rec + 0.001 ? 'received' : (row.rec > 0 ? 'partial' : 'pending');
    await pool.query(`UPDATE purchase_orders SET quantity = $1, status = $2, updated_at = NOW() WHERE id = $3`,
      [line.incomingQty, status, row.id]);
    await pool.query(
      `INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details)
       VALUES ($1, 'shopify_po_quantity_synced', 'purchase_order', $2, $3, $4)`,
      [req.user.id, row.id, row.order_number, JSON.stringify({ from: row.q, to: line.incomingQty, alreadyReceived: row.rec })]);
    res.json({ ok: true, from: row.q, to: line.incomingQty, status });
  } catch (e) {
    console.error('Shopify PO quantity sync failed:', e.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── A line's history: its receipts and corrections ──────────────────────

const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * What came in on a PO line, and what was taken back. New rows carry the
 * line's id. Older receipts carry only their note, "PO Received: <number> - …",
 * on the same product. Each comes with where it went: its sector movements,
 * or, before Stage 1, all of an oil to SA.
 */
// Known limit (code review, 5 Nov 2026): an older receipt is found by its note's
// order number and product, so when one PO has the same product on two lines,
// each line's history shows both lines' older receipts. In the data that is 3
// orders typed by hand (30.04.26 OIL_139; 2.06.26 OILS_17 and OIL_37), fully
// received before Stage 1, so everything went to SA. A correction stays capped by
// the line's OWN quantity received and comes off SA: it cannot move stock wrongly.
// Every receipt since H4 carries purchase_order_id and is exact.
async function lineHistory(db, po) {
  const txs = (await db.query(`
    SELECT t.id, t.type, t.quantity::float AS qty, t.reason, t.notes, u.name AS by,
           to_char(t.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
      FROM transactions t LEFT JOIN users u ON u.id = t.user_id
     WHERE t.product_id = $2
       AND (t.purchase_order_id = $1 OR (t.purchase_order_id IS NULL AND t.notes LIKE $3 ESCAPE '\\'))
     ORDER BY t.created_at, t.id`,
  [po.id, po.product_id, `PO Received: ${likeEscape(po.order_number)} -%`])).rows;
  const moves = txs.length ? (await db.query(
    `SELECT transaction_id, from_sector, to_sector, quantity::float AS qty FROM sector_movements WHERE transaction_id = ANY($1::int[])`,
    [txs.map((t) => t.id)])).rows : [];
  return txs.map((t) => {
    const correction = t.reason === 'receipt_correction';
    const own = moves.filter((m) => m.transaction_id === t.id);
    return {
      at: t.at, kind: correction ? 'correction' : 'receipt', quantity: t.qty, by: t.by, note: t.notes,
      lines: own.map((m) => ({ stock: correction ? m.from_sector : m.to_sector, quantity: m.qty })),
    };
  });
}

/** stock → what this line put there, net of earlier corrections. An oil only. */
function netByStock(history) {
  const net = {};
  for (const h of history) {
    const lines = h.lines.length ? h.lines : [{ stock: 'SA', quantity: h.quantity }]; // before Stage 1: all to SA
    for (const l of lines) net[l.stock] = (net[l.stock] || 0) + (h.kind === 'correction' ? -l.quantity : l.quantity);
  }
  return Object.fromEntries(Object.entries(net).filter(([, v]) => v > 0.001));
}

// ── GET /purchase-orders/history?ids=1,2 — the order sheet's receipts.
router.get('/purchase-orders/history', async (req, res) => {
  if (!notTechnician(req, res)) return;
  try {
    const ids = String(req.query.ids || '').split(',').map(Number).filter(Number.isInteger).slice(0, 200);
    const rows = ids.length ? (await pool.query(
      `SELECT id, product_id, order_number FROM purchase_orders WHERE id = ANY($1::int[])`, [ids])).rows : [];
    const out = {};
    for (const r of rows) out[r.id] = await lineHistory(pool, r);
    res.json(out);
  } catch (e) {
    console.error('PO history failed:', e.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Receiving a line ─────────────────────────────────────────────────────

/**
 * Receive `quantity` on one PO line, inside the caller's transaction. One
 * path for the two ways a receipt happens: a person (POST
 * /purchase-orders/:poId/receive, a line typed by hand before H4) and Shopify
 * (autoReceive below). It was the body of that route until 15 Dec 2026, moved
 * here unchanged except that a refusal throws instead of answering.
 *   lines      [{ to, quantity }]: an oil split across stocks (S7); none = all to the PO's stock
 *   txUserId   the ledger row's user (the person's id, or null for Shopify)
 *   actor      who did it, for the movements and the audit: a user, or null for Shopify
 */
export async function receiveLine(client, { poId, quantity, lines, notes, receivedBy, txUserId = null, actor = null }) {
  const split = Array.isArray(lines) && lines.length
    ? lines.map((l) => ({ to: l?.to, quantity: parseFloat(l?.quantity) })) : null;
  const linesTotal = split ? split.reduce((s, l) => s + (l.quantity || 0), 0) : null;
  const receivedQty = split && (quantity == null || quantity === '') ? linesTotal : parseFloat(quantity);
  if (!receivedQty || isNaN(receivedQty) || receivedQty <= 0) throw bad('quantityReceived must be a positive number');

  // FOR UPDATE: two receipts of the same PO at once queue here, so the
  // second sees what the first received and cannot over-receive.
  const po = (await client.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [poId])).rows[0];
  if (!po) throw Object.assign(new Error('Purchase order not found'), { status: 404 });
  // A cancelled line keeps its row (H4 R5), and a closed-short one its
  // quantity: what is left on them is not coming, so nothing is received.
  if (!['pending', 'partial'].includes(po.status)) {
    throw bad(`${po.order_number} is ${po.closed_short ? 'closed short' : po.status}: nothing more is received on it.`);
  }
  const alreadyReceived = parseFloat(po.quantity_received) || 0;
  const remaining = parseFloat(po.quantity) - alreadyReceived;
  if (receivedQty > remaining + 0.001) {
    throw bad(`Cannot receive ${receivedQty} — only ${remaining.toFixed(3)} remaining on this PO (ordered: ${po.quantity}, already received: ${alreadyReceived})`);
  }

  // FOR UPDATE prevents concurrent receives on the same product from reading stale stock.
  const product = (await client.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [po.product_id])).rows[0];
  if (!product) throw Object.assign(new Error('Product not found'), { status: 404 });

  // An oil goes where its lines say — with none, all of it to the PO's stock
  // (SA for a manual PO). Lines that do not add up to what arrived are a typing
  // error and are refused (S7); so is a line into a company where the oil is
  // not registered (S6) — the main store needs none.
  let receiptLines = null;
  if (product.category === 'OILS') {
    // A Shopify PO's destination names the company (P6, shared/sectors.js):
    // a line outside its stocks is refused, recorded and explained (owner,
    // 30 Oct: "registrar e bloquear e alertar").
    // A row may hold one MUSE stock inside its order's destination (a
    // purchasing code's collection, e.g. MUSE_ARCHIVE): it goes there.
    const dest = destinationByStock(po.destination_stock)
      || PO_DESTINATIONS.find((d) => d.receiveInto.includes(po.destination_stock));
    receiptLines = split || [{ to: dest ? po.destination_stock : 'SA', quantity: receivedQty }];
    if (receiptLines.some((l) => !SECTOR_KEYS.includes(l.to) || !(l.quantity > 0))) throw bad('Each line needs a stock and a quantity above zero');
    const total = receiptLines.reduce((s, l) => s + l.quantity, 0);
    if (Math.abs(total - receivedQty) > 0.001) {
      throw bad(`The lines add up to ${qtyText(total, product.unit)}; ${qtyText(receivedQty, product.unit)} arrived.`);
    }
    const outside = dest ? receiptLines.filter((l) => !dest.receiveInto.includes(l.to)) : [];
    if (outside.length) {
      const allowed = dest.receiveInto.map(sectorLabel).join(', ');
      throw Object.assign(new Error(
        `${po.order_number} is a purchase order for ${dest.label}. It can only be received into ${allowed}, `
        + `not into ${outside.map((l) => sectorLabel(l.to)).join(', ')}.`), {
        status: 400, code: 'WRONG_STOCK',
        fix: `Receive it into ${allowed}. If part of this oil really belongs to another company, receive it here first, `
          + 'then move that part with a Transfer in the Fragrance Library: the transfer records who moved it, when and why.',
        refusal: {
          productId: product.id, productName: product.name, type: 'receipt', reference: po.order_number,
          stock: outside[0].to, quantity: outside.reduce((s, l) => s + l.quantity, 0), unit: product.unit,
          destination: dest.label, allowed: dest.receiveInto,
        },
      });
    }
    for (const l of receiptLines) await requireRegistered(client, product.id, l.to);
  } else if (split) {
    throw bad('Only fragrance oil is split between stocks');
  }

  const newStock = parseFloat(product.currentStock || 0) + receivedQty;
  await client.query('UPDATE products SET "currentStock" = $1, "stockBoxes" = $2 WHERE id = $3',
    [newStock, Math.floor(newStock / (product.unitPerBox || 1)), product.id]);

  const newQtyReceived = alreadyReceived + receivedQty;
  const newStatus = newQtyReceived >= parseFloat(po.quantity) - 0.001 ? 'received' : 'partial';
  await client.query(
    `UPDATE purchase_orders SET quantity_received = $1, status = $2, received_at = NOW(), received_by = $3, updated_at = NOW() WHERE id = $4`,
    [newQtyReceived, newStatus, receivedBy || null, po.id]);

  // The ledger row names its PO line, so the line's history never depends on
  // reading this note (H4 R2).
  const tx = await client.query(
    `INSERT INTO transactions
     (product_id, product_code, product_name, category, type, quantity, unit, balance_after, notes, user_id, purchase_order_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [product.id, product.productCode || product.tag, product.name, product.category,
     'add', receivedQty, product.unit || 'units', newStock,
     `PO Received: ${po.order_number} - ${notes || 'Incoming order received'}${receivedBy ? ` (by ${receivedBy})` : ''}`,
     txUserId, po.id]);

  // One ledger row for the total, one movement per line — the SA line too, for
  // the history. The PO's Shopify cost travels with each (S8).
  for (const l of receiptLines || []) {
    await recordMovement(client, {
      productId: product.id, from: 'SUPPLIER', to: l.to, quantity: l.quantity, kind: 'receipt',
      reference: po.order_number, costPerUnit: po.cost_per_unit == null ? null : Number(po.cost_per_unit),
      transactionId: tx.rows[0].id, userId: actor?.id ?? null,
    });
  }

  // Inside the transaction: if this fails the whole receipt rolls back.
  await client.query(
    `INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details)
     VALUES ($1, 'po_received', 'product', $2, $3, $4)`,
    [actor?.id ?? null, product.id, product.name, JSON.stringify({
      orderNumber: po.order_number, quantityReceived: receivedQty, totalQuantity: parseFloat(po.quantity),
      receiveType: newStatus === 'received' ? 'full' : 'partial', unit: product.unit,
      productCode: product.productCode || product.tag, category: product.category,
      ...(receiptLines && { lines: receiptLines }),
      ...(!actor && { by: AUTO_BY }),
    })]);

  return { po, product, newStock, status: newStatus, receiptLines, receivedQty };
}

// ── POST /purchase-orders/:poId/correct — R4, owner 5 Nov ("pode ser").
// Takes back part of a receipt that never arrived. It comes off the stock(s)
// that receipt went into, under Adjust's limits: SA may go negative, a MUSE
// stock and the main store stop at zero. The person chooses what happens to
// the line: still due, or closed short. A reason is required. It writes one
// ledger row and the reversing movements, and Activity shows the ledger row.
// Nothing is deleted.
// Body: { quantity, reason, mode: 'still_due' | 'close_short', lines?: [{ from, quantity }] }
router.post('/purchase-orders/:poId/correct', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Only admin or root can correct a receipt' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { quantity, reason, mode, lines } = req.body || {};
    const qty = parseFloat(quantity);
    const why = String(reason || '').trim();
    if (!(qty > 0)) throw bad('The quantity must be more than zero');
    if (!why) throw bad('Say why the receipt is being corrected');
    if (!['still_due', 'close_short'].includes(mode)) throw bad('Choose whether the rest is still coming or the line closes short');

    const po = (await client.query(`SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE`, [req.params.poId])).rows[0];
    if (!po) throw Object.assign(new Error('Purchase order line not found'), { status: 404 });
    if (po.status === 'cancelled') throw bad('A cancelled line has no receipt to correct');
    // A Shopify order's receipts come from Shopify (15 Dec 2026). Taking one back
    // here would be undone on the next read, which takes in what Shopify shows.
    if (po.shopify_line_id) {
      throw bad(`${po.order_number} is a Shopify order: its receipts come from Shopify. If stock came in that is not on the shelf, remove it with Adjust stock and say why.`);
    }
    const product = (await client.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [po.product_id])).rows[0];
    const received = Number(po.quantity_received) || 0;
    if (qty > received + 0.001) {
      throw bad(`${po.order_number} has ${qtyText(received, product.unit)} received; a correction cannot take back more.`);
    }

    let take = [];
    if (product.category === 'OILS') {
      const net = netByStock(await lineHistory(client, po));
      const stocks = Object.keys(net);
      take = Array.isArray(lines) && lines.length
        ? lines.map((l) => ({ from: l?.from, quantity: parseFloat(l?.quantity) })).filter((l) => l.quantity > 0)
        : stocks.length === 1 ? [{ from: stocks[0], quantity: qty }] : [];
      // One entry per stock before any limit is checked: two entries for MUSE
      // would each pass "≤ what MUSE received" and together take more (code review, 5 Nov).
      take = Object.values(take.reduce((m, l) => {
        (m[l.from] ||= { from: l.from, quantity: 0 }).quantity += l.quantity;
        return m;
      }, {}));
      if (!take.length) {
        throw bad(`This line was received into ${stocks.map(sectorLabel).join(' and ')}. Say how much comes off each.`, { code: 'NEEDS_LINES', net });
      }
      const total = take.reduce((s, l) => s + l.quantity, 0);
      if (Math.abs(total - qty) > 0.001) {
        throw bad(`The lines add up to ${qtyText(total, product.unit)}; the correction is ${qtyText(qty, product.unit)}.`);
      }
      for (const l of take) {
        if (!(net[l.from] > 0)) throw bad(`${po.order_number} was not received into ${sectorLabel(l.from)}.`);
        if (l.quantity > net[l.from] + 0.001) {
          throw bad(`${sectorLabel(l.from)} received ${qtyText(net[l.from], product.unit)} on ${po.order_number}; a correction cannot take more out of it.`);
        }
        if (l.from === 'SA') continue; // SA may go negative (S3)
        const held = Number((await client.query(
          `SELECT ${l.from.toLowerCase()} AS v FROM sector_held WHERE product_id = $1`, [product.id])).rows[0]?.v || 0);
        if (l.quantity > Math.max(held, 0) + 0.001) {
          throw Object.assign(bad(
            `${sectorLabel(l.from)} holds ${qtyText(Math.max(held, 0), product.unit)} of ${product.name}. A correction can bring it to zero, not below: `
            + `it has used or moved the rest since. Correct ${qtyText(Math.max(held, 0), product.unit)} or less, and record what it used as Production.`), {
            refusal: { productId: product.id, productName: product.name, type: 'receipt_correction', reference: po.order_number,
              stock: l.from, quantity: l.quantity, held, unit: product.unit },
          });
        }
      }
    }

    const newStock = (parseFloat(product.currentStock) || 0) - qty;
    await client.query('UPDATE products SET "currentStock" = $1, "stockBoxes" = $2 WHERE id = $3',
      [newStock, Math.floor(newStock / (product.unitPerBox || 1)), product.id]);
    const where = take.length ? ` — from ${take.map((l) => `${sectorLabel(l.from)} ${qtyText(l.quantity, product.unit)}`).join(', ')}` : '';
    const txId = (await client.query(
      `INSERT INTO transactions
         (product_id, product_code, product_name, category, type, quantity, unit, balance_after, notes, user_id, reason, purchase_order_id)
       VALUES ($1,$2,$3,$4,'remove',$5,$6,$7,$8,$9,'receipt_correction',$10) RETURNING id`,
      [product.id, product.productCode || product.tag, product.name, product.category, qty, product.unit || 'units', newStock,
       `Receipt corrected — ${po.order_number} — ${why}${where}`, req.user.id, po.id])).rows[0].id;
    for (const l of take) {
      await recordMovement(client, {
        productId: product.id, from: l.from, to: 'SUPPLIER', quantity: l.quantity, kind: 'reversal',
        reason: 'receipt_correction', reference: po.order_number, notes: why, transactionId: txId, userId: req.user.id,
        avgCost: po.cost_per_unit == null ? null : Number(po.cost_per_unit), // valued as it came in
      });
    }

    const rec = received - qty;
    const closeShort = mode === 'close_short';
    const status = closeShort ? 'received' : rec > 0.001 ? 'partial' : 'pending';
    await client.query(
      `UPDATE purchase_orders SET quantity_received = $1, status = $2, closed_short = $3, closed_short_reason = $4, updated_at = NOW() WHERE id = $5`,
      [rec, status, closeShort, closeShort ? why : null, po.id]);
    await client.query(
      `INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details)
       VALUES ($1, 'po_receipt_corrected', 'product', $2, $3, $4)`,
      [req.user.id, product.id, product.name, JSON.stringify({
        orderNumber: po.order_number, quantity: qty, unit: product.unit, reason: why, mode, lines: take,
        productCode: product.productCode, category: product.category })]);
    await client.query('COMMIT');
    res.json({
      ok: true, status, received: rec, newStock,
      sectors: product.category === 'OILS' ? await balancesAfterCommit(product.id, newStock) : null,
    });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    await recordRefusal(req.user, e);
    if (e.status) return res.status(e.status).json({ ...errorBody(e), ...(e.net && { code: e.code, net: e.net }) });
    console.error('Receipt correction failed:', e);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ── POST /purchase-orders/:poId/cancel — R5. A line nothing has arrived on is
// cancelled. A line with receipts is closed short instead: what arrived stays
// recorded, and nothing more is expected. Either way the row stays, with the
// reason and who did it. Today's "Clear" deleted the row, which is how
// #PO283's two Christmas lines could be offered for accepting again.
router.post('/purchase-orders/:poId/cancel', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Only admin or root can cancel a purchase order line' });
  const why = String(req.body?.reason || '').trim();
  if (!why) return res.status(400).json({ error: 'Say why the line is cancelled' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const po = (await client.query(
      `SELECT po.*, p.name AS product_name, p."productCode" AS product_code, p.unit, p.category
         FROM purchase_orders po JOIN products p ON p.id = po.product_id WHERE po.id = $1 FOR UPDATE OF po`, [req.params.poId])).rows[0];
    if (!po) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Purchase order line not found' }); }
    if (!['pending', 'partial'].includes(po.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `This line is already ${po.closed_short ? 'closed short' : po.status}.` });
    }
    const received = Number(po.quantity_received) || 0;
    const closeShort = received > 0.001;
    if (closeShort) {
      await client.query(`UPDATE purchase_orders SET status = 'received', closed_short = true, closed_short_reason = $1, updated_at = NOW() WHERE id = $2`, [why, po.id]);
    } else {
      await client.query(`UPDATE purchase_orders SET status = 'cancelled', cancel_reason = $1, cancelled_at = NOW(), cancelled_by = $2, updated_at = NOW() WHERE id = $3`,
        [why, req.user.name || null, po.id]);
    }
    await client.query(
      `INSERT INTO audit_log (user_id, action, entity_type, entity_id, entity_name, details)
       VALUES ($1, $2, 'product', $3, $4, $5)`,
      [req.user.id, closeShort ? 'po_closed_short' : 'po_cancelled', po.product_id, po.product_name, JSON.stringify({
        orderNumber: po.order_number, quantity: Number(po.quantity), received, unit: po.unit, reason: why,
        productCode: po.product_code, category: po.category })]);
    await client.query('COMMIT');
    res.json({ ok: true, status: closeShort ? 'closed_short' : 'cancelled' });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('PO cancel failed:', e.message);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ── No order is raised or deleted outside Shopify any more (D3, R5) ──────
// The routes answer with what to do instead, so an old screen or a bookmark
// meets a reason, not a 404.
const gone = (error) => (req, res) => res.status(410).json({ error });
const RAISE = 'Purchase orders are raised in Shopify. This platform reads them from there.';
router.post('/products/:id/incoming', gone(RAISE));
router.get('/po/template', gone(RAISE));
router.post('/po/import/preview', gone(RAISE));
router.post('/po/import/confirm', gone(RAISE));
router.delete('/purchase-orders/:poId', gone('Cancel the line in Purchase Orders: it asks why, and keeps the record.'));

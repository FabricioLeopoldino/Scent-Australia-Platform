// Daily check (PLAN_PLATFORM_RELIABILITY.md, phase 2): everything that needs a
// person, from SA and MUSE, on one page — and the same list posted to a Teams channel at 07:00
// on warehouse days, so a problem reaches someone instead of waiting to be found.
//
// Every section reads an alarm the platform ALREADY keeps; nothing new is
// detected here. Sections with nothing in them are left out of the post.
//
// Posting needs TEAMS_WEBHOOK_URL in the environment (Render). Without it the
// page works and nothing is sent. Owner, 9 Dec 2026: a test channel with him and Pamela.
import express from 'express';
import { saPool, smPool } from '../db.js';
import { requireRole } from './auth.js';
import { warehouseDate, withinWarehouseHours, WAREHOUSE_TZ } from '../../shared/warehouse-hours.js';

const LIST = 15; // items per section in the Teams post; the page asks for all. The count is always the full one.

async function section(key, title, why, sql, pool, map = (r) => r) {
  const rows = (await pool.query(sql)).rows.map(map);
  return { key, title, why, count: rows.length, items: rows };
}

export async function buildDailyCheck({ all = false } = {}) {
  const sections = await Promise.all([
    // MUSE store orders the platform could not read (the dashboard's alarm).
    section('muse_unread', 'MUSE orders the platform could not read',
      'Paid or shipped on the MUSE store, but a line could not be matched, so nothing was made or deducted for it.', `
      SELECT u.entity_name AS ref, to_char((u.created_at AT TIME ZONE 'UTC') AT TIME ZONE '${WAREHOUSE_TZ}', 'DD/MM HH24:MI') AS at,
             jsonb_array_length(COALESCE(u.details->'unmatched', '[]'::jsonb)) AS lines
        FROM audit_log u
       WHERE u.action IN ('shopify_order_unmatched', 'muse_fulfillment_unmatched')
         AND NOT EXISTS (SELECT 1 FROM audit_log r WHERE r.action = 'shopify_order_unmatched_resolved'
                          AND r.details->>'shopify_order_id' = COALESCE(u.details->>'shopify_order_id', u.details->>'order_id'))
       ORDER BY u.created_at DESC`, smPool, (r) => `${r.ref} — ${r.lines} line(s), ${r.at}`),
    // What the MUSE store sent that waits for a link or a store fix.
    section('muse_new_from_shopify', 'MUSE products waiting on the "New from Shopify" panel',
      'A product from the store waits for its fragrance or format, or has a mistake to fix on the store.', `
      SELECT collection, product_title, variant_title, reason FROM muse_shopify_pending ORDER BY collection, product_title`, smPool,
      (r) => `${r.product_title}${r.variant_title && r.variant_title !== 'Default Title' ? ' / ' + r.variant_title : ''} (${r.collection}): ${r.reason}`),
    // SA shop sales of a SKU the platform does not know (the Unmatched sales page), last 2 days.
    section('sa_unmatched_sales', 'Scent Australia sales with no stock moved (last 2 days)',
      'Sold on the SA store under a code the platform does not know, so no stock left the books.', `
      SELECT w.shopify_order, w.sku, w.quantity FROM webhook_skipped w
       WHERE w.skipped_at > now() - interval '2 days'
         AND COALESCE(w.topic, '') NOT ILIKE '%cancel%'
         AND COALESCE(w.sku, '') !~ '^(SA_SS_|SA_REED_)' AND COALESCE(w.sku, '') !~ '^SA_RM_[0-9]{3}$' AND COALESCE(w.sku, '') <> 'XMAS2026'
       ORDER BY w.skipped_at DESC`, saPool, (r) => `${r.shopify_order}: ${r.sku || '(no SKU)'} ×${r.quantity}`),
    // Oils at or under the minimum someone set.
    section('oils_below_minimum', 'Fragrance oils at or below their minimum',
      'Below the minimum set on the oil: time to check purchase orders.', `
      SELECT "productCode" AS code, name, "currentStock"::float AS stock, "minStockLevel"::float AS min
        FROM sa.products WHERE category = 'OILS' AND COALESCE(status, 'active') = 'active'
         AND "minStockLevel" > 0 AND "currentStock" <= "minStockLevel"
       ORDER BY ("currentStock" - "minStockLevel")`, saPool,
      (r) => `${r.code} ${r.name.trim()}: ${(r.stock / 1000).toFixed(1)} L (minimum ${(r.min / 1000).toFixed(1)} L)`),
    // CROSSED below zero in the last day: a movement took a balance that was
    // zero or more to below zero. Long-standing negatives are known and normal
    // (owner) and only moving further down is not news — first draft listed
    // SA_RM_00005 at -1854 for selling one more, which is exactly that noise.
    section('new_negatives', 'Went below zero in the last day',
      'A balance that was zero or more went under zero: something left that the books did not have.', `
      WITH sa_moves AS (
        SELECT product_id, created_at, balance_after::float AS bal,
               lag(balance_after::float) OVER (PARTITION BY product_id ORDER BY created_at, id) AS prev
          FROM sa.transactions),
      sm_moves AS (
        SELECT product_id, created_at, balance_after::float AS bal,
               lag(balance_after::float) OVER (PARTITION BY product_id ORDER BY created_at, id) AS prev
          FROM sm.transactions)
      SELECT 'SA' AS sys, p."productCode" AS code, p.name, p."currentStock"::float AS stock, p.unit FROM sa.products p
       WHERE p."currentStock" < 0 AND EXISTS (SELECT 1 FROM sa_moves m WHERE m.product_id = p.id::text
         AND m.created_at > (now() AT TIME ZONE 'UTC') - interval '1 day' AND m.bal < 0 AND COALESCE(m.prev, 0) >= 0)
      UNION ALL
      SELECT 'MUSE', p.product_code, p.name, p.current_stock::float, p.unit FROM sm.products p
       WHERE p.current_stock < 0 AND p.sa_product_id IS NULL AND NOT COALESCE(p.archived, false)
         AND EXISTS (SELECT 1 FROM sm_moves m WHERE m.product_id = p.id
           AND m.created_at > (now() AT TIME ZONE 'UTC') - interval '1 day' AND m.bal < 0 AND COALESCE(m.prev, 0) >= 0)`, saPool,
      (r) => `${r.sys} ${r.code} ${String(r.name).trim()}: ${r.stock} ${r.unit || ''}`.trim()),
    // Writes to the MUSE store that gave up (only used once MUSE sync is switched on).
    section('shopify_sync_failed', 'Updates to the MUSE store that failed',
      'The platform tried to update the MUSE store and gave up after its retries.', `
      SELECT action_type, attempts, left(COALESCE(last_error, ''), 120) AS err FROM pending_shopify_sync WHERE status = 'failed' ORDER BY id DESC`, smPool,
      (r) => `${r.action_type} after ${r.attempts} attempts: ${r.err}`),
  ]);
  if (!all) for (const s of sections) s.items = s.items.slice(0, LIST);
  return { generated_at: new Date().toISOString(), date: warehouseDate(), sections, needs_attention: sections.reduce((n, s) => n + s.count, 0) };
}

// ── The page's data ──────────────────────────────────────────────────────────
const router = express.Router();
router.get('/daily-check', requireRole('root', 'admin'), async (req, res) => {
  try { res.json(await buildDailyCheck({ all: true })); }
  catch (e) { console.error('[daily-check]', e.message); res.status(500).json({ error: 'Failed to build the daily check' }); }
});
// Posts it now: to check the Teams channel once it is set up.
router.post('/daily-check/send', requireRole('root'), async (req, res) => {
  try {
    const r = await sendDailyCheck();
    if (!r.sent) return res.status(400).json({ error: r.reason });
    res.json(r);
  } catch (e) { console.error('[daily-check/send]', e.message); res.status(500).json({ error: `Not sent: ${e.message}` }); }
});
export default router;

// ── The Teams post ───────────────────────────────────────────────────────────
// Owner, 9 Dec 2026: no person's password goes into the platform (a mailbox
// password, let alone an admin's, would open the whole Microsoft 365 account).
// A Teams channel Workflow ("post to a channel when a webhook request is
// received") gives a URL that can ONLY post into that one channel; if it leaks,
// deleting the workflow kills it. TEAMS_WEBHOOK_URL in Render; never logged.
const teamsUrl = () => String(process.env.TEAMS_WEBHOOK_URL || '').trim();
const ready = () => teamsUrl().startsWith('https://');

// The Adaptive Card a Teams Workflow posts as it is.
export function teamsCard(check) {
  const open = check.sections.filter((s) => s.count);
  const body = [
    { type: 'TextBlock', size: 'Medium', weight: 'Bolder', wrap: true, text: `Platform daily check — ${check.date}` },
    { type: 'TextBlock', wrap: true, spacing: 'None', isSubtle: true,
      text: open.length ? `${check.needs_attention} thing(s) need a look.` : 'Nothing needs a look today.' },
  ];
  for (const s of open) {
    body.push({ type: 'TextBlock', weight: 'Bolder', wrap: true, spacing: 'Medium', text: `${s.title} (${s.count})` });
    body.push({ type: 'TextBlock', wrap: true, spacing: 'None', isSubtle: true, size: 'Small', text: s.why });
    const more = s.count > s.items.length ? `\n- … and ${s.count - s.items.length} more on the Daily check page` : '';
    body.push({ type: 'TextBlock', wrap: true, spacing: 'Small', size: 'Small', text: s.items.map((i) => `- ${i}`).join('\n') + more });
  }
  body.push({ type: 'TextBlock', wrap: true, spacing: 'Medium', size: 'Small', isSubtle: true,
    text: 'Full list: the platform → History & Activity → Daily check.' });
  return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null,
    content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body } }] };
}

export async function sendDailyCheck() {
  if (!ready()) return { sent: false, reason: 'Teams is not set up (TEAMS_WEBHOOK_URL)' };
  const check = await buildDailyCheck();
  const r = await fetch(teamsUrl(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(teamsCard(check)) });
  if (!r.ok) throw new Error(`Teams answered ${r.status} ${r.statusText}`);
  return { sent: true, to: 'the Teams channel', needs_attention: check.needs_attention };
}
// Once per warehouse day, from 07:00, inside the window the database is already
// kept awake for (no extra hosting cost). The day it went out is stored, so a
// restart or a second instance does not send it twice.
export function startDailyCheckPost() {
  if (process.env.NODE_ENV !== 'production') return;
  if (!ready()) { console.log('[daily-check] Teams not set up — the page works, nothing is posted'); return; }
  const tick = async () => {
    try {
      const hm = new Intl.DateTimeFormat('en-GB', { timeZone: WAREHOUSE_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
      if (!withinWarehouseHours() || hm < '07:00') return;
      const today = warehouseDate();
      const claim = await smPool.query(
        `INSERT INTO system_settings (key, value, updated_at) VALUES ('daily_check_last_sent', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
         WHERE system_settings.value < EXCLUDED.value RETURNING value`, [today]);
      if (!claim.rows[0]) return; // already sent today
      try {
        const r = await sendDailyCheck();
        console.log(`[daily-check] ${today}: ${r.sent ? `sent to ${r.to} (${r.needs_attention} to look at)` : r.reason}`);
      } catch (e) {
        // Not sent: give the day back so the next tick tries again.
        await smPool.query(`UPDATE system_settings SET value = '' WHERE key = 'daily_check_last_sent' AND value = $1`, [today]);
        throw e;
      }
    } catch (e) { console.error('[daily-check] not sent:', e.message); }
  };
  setInterval(tick, 5 * 60 * 1000);
  setTimeout(tick, 60 * 1000);
}

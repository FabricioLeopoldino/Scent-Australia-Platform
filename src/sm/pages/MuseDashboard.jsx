import { useState, useEffect } from 'react'
import { Star, Package, TrendingUp, TrendingDown, AlertTriangle, FlaskConical, ShoppingBag, ArrowRight } from 'lucide-react'
import axios from 'axios'
import { useLocation } from 'wouter'
import { useToast } from '../SMModule.jsx'
import { splitVolume } from '../utils/volume.js'
import { fmtDate, fmt } from '../utils/date.js'
import MuseHeader from '../components/MuseHeader.jsx'
import { inCollection, activeCollection } from '../collection.js'
import GlowingEffect from '../components/GlowingEffect.jsx'
import SearchSelect from '../components/SearchSelect.jsx'

function api() { return { headers: { Authorization: `Bearer ${localStorage.getItem('platform_token')}` } } }

export default function MuseDashboard() {
  const [masters, setMasters]     = useState([])
  const [variants, setVariants]   = useState([])
  const [orders, setOrders]       = useState([])
  const [fragrances, setFragrances] = useState([])
  const [materials, setMaterials] = useState([])
  const [oil, setOil]             = useState(null)
  const [toShip, setToShip]       = useState([])
  const [unread, setUnread]       = useState([])
  const [loading, setLoading]     = useState(true)
  const [, navigate]              = useLocation()
  const { addToast } = useToast()

  useEffect(() => { load() }, [])

  async function load() {
    setLoading(true)
    try {
      const [m, p, o, f, mat, oilPos, ship, unmatched] = await Promise.all([
        axios.get('/api/masters', { ...api(), params: { segment: 'MUSE' } }),
        axios.get('/api/products', { ...api(), params: { category: 'FINISHED_GOOD' } }),
        axios.get('/api/production-orders', api()),
        axios.get('/api/products', { ...api(), params: { category: 'FRAGRANCE' } }),
        axios.get('/api/products', api()),
        // The oil lives in SA, so this panel could not see it. SA warns its own
        // users; whoever runs MUSE never saw that a scent behind their range was
        // running low. Failing softly: an oil read that breaks must not take the
        // whole dashboard down with it.
        axios.get('/api/dashboard/oil-position', api()).catch(() => ({ data: null })),
        // Orders paid on the store that need nothing MADE — just picked and
        // posted. They used to create no record at all, so #1022 sat unshipped
        // and invisible from a Sunday until the Monday check found it.
        axios.get('/api/dashboard/awaiting-shipment', api()).catch(() => ({ data: [] })),
        // Lines the store sold that the platform could not identify. The alarm
        // has always been written to the audit log; until 24/08/2026 nothing
        // read it, so five orders sat unseen for six days.
        axios.get('/api/dashboard/unmatched-orders', api()).catch(() => ({ data: [] })),
      ])
      setOil(oilPos.data)
      setToShip(ship.data || [])
      setUnread(unmatched.data || [])
      // The open tile's collection only (materials and orders are MUSE-wide).
      setMasters(m.data.filter(x => inCollection(x)))
      setVariants(p.data.filter(v => v.segment === 'MUSE' && v.master_product_id && !v.archived && inCollection(v)))
      // Components, labels and raw materials — the things that actually run out.
      // They were invisible here until 2026-08-12, so a label at zero showed
      // nowhere while 445 made-to-order variants shouted "out of stock".
      setMaterials((mat.data || []).filter(x =>
        ['COMPONENT', 'LABEL', 'RAW_MATERIAL'].includes(x.category)
        && !x.is_master && !x.archived && (x.segment === 'MUSE' || x.segment === 'SHARED')))
      // MUSE orders of the open tile's collection: an order belongs where any of
      // its lines' formats does (Library, Atelier, Archive).
      setOrders(o.data.filter(o => !o.client_id && (o.lines || []).some((l) => inCollection(l))))
      setFragrances(f.data)
    } catch { addToast('Failed to load MUSE dashboard', 'error') }
    finally { setLoading(false) }
  }

  // Clearing is a decision, not a delete: it writes its own audit event beside
  // the alarm, so "who said this was fine" survives.
  async function resolveUnread(o) {
    const note = window.prompt(
      `Clear "${o.order_ref}" from this list?

Say why, so the record shows it — for example "marketing test" or "raised by hand as SM-005".`, '')
    if (note === null) return
    try {
      await axios.post(`/api/dashboard/unmatched-orders/${o.shopify_order_id}/resolve`, { note }, api())
      setUnread((prev) => prev.filter((x) => x.shopify_order_id !== o.shopify_order_id))
      addToast(`${o.order_ref} cleared`, 'success')
    } catch { addToast('Could not clear it', 'error') }
  }

  if (loading) return <div style={{ padding: 28, color: 'rgba(232,234,242,0.4)' }}>Loading...</div>

  const activeOrders   = orders.filter(o => ['draft', 'confirmed', 'queued', 'in_production', 'waiting_external'].includes(o.status))
  const recentProduced = orders.filter(o => o.status === 'fulfilled').slice(0, 5)
  // A MUSE variant sitting at zero is NORMAL — the range is made to order, and
  // 445 of 450 are at zero on any given day. Flagging those as "out of stock"
  // filled this panel with 445 false alarms and hid the ten materials that were
  // genuinely negative. An alarm that always fires is one nobody reads.
  //
  // So the rule is the same one the SM dashboard already uses: something is only
  // low when a minimum was DELIBERATELY set and the stock is under it. Negative
  // is always wrong, minimum or not — it means material left that we never knew
  // we had. Availability subtracts what is already reserved, matching the stock
  // table so the two screens cannot disagree.
  const avail = (x) => (parseFloat(x.current_stock) || 0) - (parseFloat(x.reserved_qty) || 0)
  const watched = [...materials, ...variants]
  const negative = watched.filter(x => (parseFloat(x.current_stock) || 0) < 0)
  const lowStock = watched.filter(x => !negative.includes(x)
    && parseFloat(x.min_stock_level || 0) > 0 && avail(x) < parseFloat(x.min_stock_level))
  const madeToOrder = variants.filter(v => parseFloat(v.current_stock) <= 0
    && !(parseFloat(v.min_stock_level || 0) > 0)).length
  const totalStock     = variants.reduce((s, v) => s + parseFloat(v.current_stock || 0), 0)
  const topStock       = [...variants].sort((a, b) => parseFloat(b.current_stock) - parseFloat(a.current_stock)).slice(0, 5)

  // Master lookup for variant display
  const masterById = {}
  masters.forEach(m => { masterById[m.id] = m })

  return (
    <div style={{ padding: 28, maxWidth: 1600 }}>
      <MuseHeader subtitle="Dashboard" />
      {/* Header */}
      <div style={{ marginBottom: 28 }}>
        <h1 className="ed-title">MUSE Dashboard</h1>
        <p className="ed-sub">Own brand overview · masters, variants, production.</p>
      </div>

      {/* Stats row */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 14, marginBottom: 28 }}>
        <StatCard label="MUSE Masters" value={masters.length} color="#fbbf24" icon={<Star size={16} />} onClick={() => navigate('/muse/products')} />
        <StatCard label="Active Variants" value={variants.length} color="#60a5fa" icon={<Package size={16} />} onClick={() => navigate('/muse-stock')} />
        <StatCard label="Total Stock" value={(() => { const s = splitVolume(totalStock, 'units'); return `${s.value}` })()} subValue="units across all variants" color="#4ade80" icon={<TrendingUp size={16} />} />
        <StatCard label="Active Orders" value={activeOrders.length} color="#a78bfa" icon={<ShoppingBag size={16} />} />
        <StatCard label="Needs Attention" value={negative.length + lowStock.length}
          subValue={negative.length ? `${negative.length} below zero` : 'materials under minimum'}
          color={negative.length ? '#f87171' : lowStock.length > 0 ? '#fbbf24' : '#4ade80'}
          icon={<AlertTriangle size={16} />} onClick={() => navigate('/muse-stock')} />
      </div>

      <NewFromShopify addToast={addToast} />

      {/* An order the store accepted and the platform could not read. Above
          everything, including waiting-to-ship: that list has a customer
          waiting for a parcel, this one has a customer waiting for work that
          nobody knows about. Hidden when empty. */}
      {unread.length > 0 && (
        <div style={{ marginBottom: 24 }}>
          <Card title="Orders the platform could not read" color="#f87171" icon={<AlertTriangle size={14} />}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 14, lineHeight: 1.6 }}>
              These were paid on the store, but the products carry no SKU, so the platform
              could not tell what was sold. <strong>No production work was raised for the lines below.</strong>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {/* One order can raise this twice, when ordered and again when fulfilled
                  (#1048 / #1048.1): the key carries the event, so React keeps both. */}
              {unread.map((o) => (
                <div key={`${o.action}:${o.shopify_order_id}`} style={{ padding: '12px 14px', background: 'var(--surface-2)', border: '1px solid rgba(248,113,113,0.4)', borderRadius: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'monospace' }}>{o.order_ref}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>{fmt(o.created_at)}</span>
                      <button onClick={() => resolveUnread(o)} style={{ background: 'none', border: '1px solid rgba(232,234,242,0.25)', borderRadius: 6, color: 'var(--text-muted)', fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.1em', padding: '4px 10px', cursor: 'pointer' }}>
                        Mark handled
                      </button>
                    </div>
                  </div>

                  {/* A partly-read order is the dangerous one: it looks finished. */}
                  {o.production_order_number && (
                    <div style={{ fontSize: 11, color: '#fbbf24', marginTop: 6 }}>
                      Part of this order WAS read and became {o.production_order_number} ({o.production_order_status}).
                      The lines below are not in it.
                    </div>
                  )}

                  <div style={{ marginTop: 8 }}>
                    {(o.lines || []).map((l, i) => (
                      <div key={i} style={{ fontSize: 12, color: 'var(--text-primary)', marginTop: 6 }}>
                        <strong>{l.qty} ×</strong> {l.title}
                        {l.variant_title ? ` — ${l.variant_title}` : ''}
                        <span style={{ color: 'var(--text-muted)', marginLeft: 8, fontSize: 10 }}>
                          {l.reason === 'no_sku' ? 'no SKU on the store' : `SKU ${l.sku} is not in the catalogue`}
                        </span>
                        {(l.properties || []).filter((pr) => !pr.name.startsWith('_')).map((pr, j) => (
                          <div key={j} style={{ fontSize: 10, color: 'var(--text-muted)', marginLeft: 16 }}>
                            {pr.name}: {pr.value}
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 12, lineHeight: 1.5 }}>
              The fix is on the store side: give the product a SKU that matches the catalogue.
              Until then the work has to be raised by hand.
            </div>
          </Card>
        </div>
      )}

      {/* Paid on the store, nothing to make, waiting to be picked and posted.
          Deliberately above everything else: it is the only thing on this page
          with a customer already waiting. Hidden when empty — an always-present
          empty box teaches people to stop looking. */}
      {toShip.length > 0 && (
        <div style={{ marginBottom: 24 }}>
          <Card title="Paid — waiting to ship" color="#4ade80" icon={<ShoppingBag size={14} />}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {toShip.map((o) => (
                <div key={o.shopify_order_id} style={{ padding: '10px 12px', background: 'var(--surface-2)', border: '1px solid rgba(74,222,128,0.35)', borderRadius: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                    <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'monospace' }}>{o.order_ref}</span>
                    <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>{fmtDate(o.created_at)}</span>
                  </div>
                  {(o.lines || []).map((l, i) => (
                    <div key={i} style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
                      {l.qty} × {l.variant} <span style={{ fontFamily: 'monospace' }}>{l.sku}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 10, lineHeight: 1.5 }}>
              These need no production — the stock is already on the shelf. They clear
              from here when the order is marked fulfilled on the store.
            </div>
          </Card>
        </div>
      )}

      {/* Row: Top variants + Low/Out of stock */}
      <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 18, marginBottom: 24 }}>
        {/* Top variants by stock */}
        <Card title="Top Variants by Stock" color="#60a5fa" icon={<Package size={14} />} action={{ label: 'View all', onClick: () => navigate('/muse-stock') }}>
          {topStock.length === 0 ? (
            <Empty text="No variants yet" hint="Create a MUSE Master with fragrances, then run a production order" />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {topStock.map(v => {
                const master = masterById[v.master_product_id]
                const fragName = v.name?.includes('—') ? v.name.split('—').slice(1).join('—').trim() : v.name
                const s = splitVolume(v.current_stock, v.unit)
                const isLow = parseFloat(v.current_stock) < parseFloat(v.min_stock_level || 0)
                const isOut = parseFloat(v.current_stock) <= 0
                return (
                  <div key={v.id} onClick={() => navigate('/muse-stock')} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, cursor: 'pointer', transition: 'border-color .15s' }}
                    onMouseEnter={e => e.currentTarget.style.borderColor = 'var(--border-h)'}
                    onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--border)'}
                  >
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{master?.name || '(unknown master)'}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>{fragName}</div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div style={{ fontSize: 15, fontWeight: 700, color: isOut ? '#f87171' : isLow ? '#fbbf24' : '#4ade80' }}>
                        {s.value} <span style={{ fontSize: 10, color: 'rgba(232,234,242,0.4)' }}>{s.unit}</span>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>

        {/* Low/Out of stock */}
        <Card title="Stock Alerts" color="#fbbf24" icon={<AlertTriangle size={14} />}>
          {negative.length === 0 && lowStock.length === 0 ? (
            <Empty text="Nothing below its minimum"
              hint={madeToOrder ? `${madeToOrder} variants sit at zero, which is normal — they are made to order` : 'No item is under the level set for it'} />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {[...negative, ...lowStock].slice(0, 8).map(x => {
                const isNeg = negative.includes(x)
                const master = masterById[x.master_product_id]
                // A material has no master; a variant reads better as format + scent.
                const title = master ? master.name : x.name
                const sub = master
                  ? (x.name?.includes('—') ? x.name.split('—').slice(1).join('—').trim() : x.name)
                  : `${Number(x.current_stock)} ${x.unit || ''}${Number(x.min_stock_level) > 0 ? ` · min ${Number(x.min_stock_level)}` : ''}`
                return (
                  <div key={x.id} style={{ padding: '9px 12px', background: 'var(--surface-2)', border: `1px solid ${isNeg ? 'rgba(248,113,113,0.35)' : 'var(--border)'}`, borderRadius: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</div>
                        <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sub}</div>
                      </div>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10, fontWeight: 600, flexShrink: 0, color: isNeg ? '#f87171' : '#fbbf24' }}>
                        <span style={{ width: 6, height: 6, borderRadius: '50%', background: isNeg ? '#f87171' : '#fbbf24', flexShrink: 0 }} />
                        {isNeg ? 'Below zero' : 'Low'}
                      </span>
                    </div>
                  </div>
                )
              })}
              {(negative.length + lowStock.length) > 8 && (
                <div style={{ fontSize: 10, color: 'var(--text-muted)', textAlign: 'center', paddingTop: 2 }}>
                  and {negative.length + lowStock.length - 8} more
                </div>
              )}
            </div>
          )}
        </Card>
      </div>

      {/* Oil behind the range — the one thing this panel could not see */}
      {oil && oil.total > 0 && (
        <div style={{ marginBottom: 18 }}>
          <Card title="Fragrance Oil" color="#f0abfc" icon={<FlaskConical size={14} />}
            action={{ label: 'Fragrance Library', onClick: () => navigate('/fragrance-library') }}>
            <div style={{ display: 'flex', gap: 18, marginBottom: oil.below.length || oil.no_minimum.length ? 14 : 0, flexWrap: 'wrap' }}>
              <OilTally n={oil.below.length} label="below minimum" color="#fbbf24" />
              <OilTally n={oil.no_minimum.length} label="no minimum set" color="#94a3b8" />
              <OilTally n={oil.healthy} label="healthy" color="#4ade80" />
              <OilTally n={oil.total} label="oils behind the range" color="rgba(232,234,242,0.5)" />
            </div>

            {oil.below.length === 0 && oil.no_minimum.length === 0 ? (
              <Empty text="Every oil behind the range is above its minimum" />
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14 }}>
                {/* Below a minimum somebody chose: act. */}
                {oil.below.length > 0 && (
                  <OilList rows={oil.below} tone="#fbbf24" heading="Below minimum"
                    note="Someone set a level for these and stock is under it."
                    right={(r) => `${Math.round(r.stock)} / ${Math.round(r.min_stock)} ${r.unit || 'ml'}`} />
                )}
                {/* No minimum at all: not an alarm, an unanswered question. Kept
                    separate because merging the two is what made this dashboard
                    show 445 false alerts before 2026-08-12. */}
                {oil.no_minimum.length > 0 && (
                  <OilList rows={oil.no_minimum} tone="#94a3b8" heading="No minimum set"
                    note="These can never raise a warning, however low they get."
                    right={(r) => `${Math.round(r.stock)} ${r.unit || 'ml'}`} />
                )}
              </div>
            )}
            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 12, lineHeight: 1.5 }}>
              Oil is held by Scent Australia; this is a read-only view of it.
              Whether a variant is currently on sale is not shown here — the launch
              readiness check answers that.
            </div>
          </Card>
        </div>
      )}

      {/* Row: Active production + Recent produced */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 18 }}>
        {/* Active production */}
        {/* A MUSE order is followed in Shopify, not on the Production Orders
            screen, which these tiles no longer show (owner, 9 Dec 2026): each
            row says what is being made and opens the order in the store. */}
        <Card title="Active Production" color="#a78bfa" icon={<ShoppingBag size={14} />}>
          {activeOrders.length === 0 ? (
            <Empty text="No active orders" hint="Orders paid on the store appear here while they are made" />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {activeOrders.slice(0, 6).map(o => (
                <div key={o.id} onClick={() => o.shopify_admin_url && window.open(o.shopify_admin_url, '_blank', 'noopener')}
                  title={o.shopify_admin_url ? `Open ${o.shopify_order_number || 'the order'} in Shopify` : 'Not a store order'}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, cursor: o.shopify_admin_url ? 'pointer' : 'default', transition: 'border-color .15s' }}
                  onMouseEnter={e => e.currentTarget.style.borderColor = 'var(--border-h)'}
                  onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--border)'}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'monospace' }}>
                      {o.order_number}{o.shopify_order_number && <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}> · {o.shopify_order_number}</span>}
                    </div>
                    {(o.lines || []).slice(0, 3).map((l) => (
                      <div key={l.id} style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {l.quantity} × {l.variant_name || l.fg_product_name || l.product_type}
                      </div>
                    ))}
                    {(o.lines?.length || 0) > 3 && <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>+ {o.lines.length - 3} more</div>}
                    {o.due_date && <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>Due {fmtDate(o.due_date)}</div>}
                  </div>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10, fontWeight: 600, color: '#a78bfa' }}>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#a78bfa', flexShrink: 0 }} />
                    {o.status.replace('_', ' ')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>

        {/* Recently produced */}
        <Card title="Recently Fulfilled" color="#4ade80" icon={<TrendingUp size={14} />}>
          {recentProduced.length === 0 ? (
            <Empty text="No fulfilled orders yet" hint="Completed MUSE orders show here after auto-fulfilled" />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {recentProduced.map(o => (
                <div key={o.id} onClick={() => o.shopify_admin_url && window.open(o.shopify_admin_url, '_blank', 'noopener')}
                  title={o.shopify_admin_url ? `Open ${o.shopify_order_number || 'the order'} in Shopify` : undefined}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, cursor: o.shopify_admin_url ? 'pointer' : 'default' }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'monospace' }}>
                      {o.order_number}{o.shopify_order_number && <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}> · {o.shopify_order_number}</span>}
                    </div>
                    <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>
                      {o.lines?.length || 0} line{o.lines?.length !== 1 ? 's' : ''} · Fulfilled {fmtDate(o.updated_at)}
                    </div>
                  </div>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10, fontWeight: 600, color: '#4ade80' }}>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#4ade80', flexShrink: 0 }} />
                    Done
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {/* Quick actions */}
      <div style={{ marginTop: 28, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <QuickAction label="Create New Master" icon={<Star size={14} />} color="#fbbf24" onClick={() => navigate('/muse/products')} />
        <QuickAction label="View Fragrances" icon={<FlaskConical size={14} />} color="#a78bfa" onClick={() => navigate('/fragrances')} />
      </div>
    </div>
  )
}

// ─── Components ───
function StatCard({ label, value, subValue, color, icon, onClick }) {
  return (
    <div onClick={onClick} className="card" style={{ padding: '18px 20px', cursor: onClick ? 'pointer' : 'default' }}>
      <div style={{ marginBottom: 12 }}>
        <span className="eyebrow">{label}</span>
      </div>
      <div className="kpi-num" style={{ fontSize: 34 }}>{value}</div>
      {subValue && <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 8 }}>{subValue}</div>}
    </div>
  )
}

// What the MUSE store sent that needs a person (PRD_MUSE_SHOPIFY_CATALOG.md).
// Shopify owns the product; the platform links only the fragrance (oil) and
// the format (bill of materials). Hidden when nothing waits.
function NewFromShopify({ addToast }) {
  const [pending, setPending] = useState([])
  const [masters, setMasters] = useState([])
  const [oils, setOils]       = useState([])
  const [pick, setPick]       = useState({})   // group key → chosen oil / master id
  const [busy, setBusy]       = useState(false)

  async function load() {
    try {
      const [p, f] = await Promise.all([
        axios.get('/api/muse-catalog/pending', api()),
        axios.get('/api/fragrance-library', { ...api(), params: { segment: 'MUSE' } }),
      ])
      // The open tile's collection only; with none (OPS, History) everything.
      setPending((p.data.pending || []).filter((r) => !activeCollection() || r.collection === activeCollection())); setMasters(p.data.masters || []); setOils(f.data || [])
    } catch { /* the rest of the dashboard must not fail with this panel */ }
  }
  useEffect(() => { load() }, [])

  async function run(fn, ok) {
    setBusy(true)
    try { const r = await fn(); addToast(ok(r.data), 'success'); await load() }
    catch (e) { addToast(e.response?.data?.error || 'It did not work', 'error') }
    finally { setBusy(false) }
  }
  const checkStore = () => run(() => axios.post('/api/muse-catalog/check-store', {}, api()),
    (d) => `Store read: ${d.products} products, ${d.created.length} new, ${d.updated} updated, ${d.archived} archived, ${d.issues} need a look`)

  // One card per Shopify product (a Library or Archive fragrance; an Atelier format).
  const groups = {}
  for (const r of pending) (groups[r.shopify_product_id] ||= { ...r, rows: [] }).rows.push(r)

  return (
    <div style={{ marginBottom: 24 }}>
      {pending.length > 0 && (
        <Card title={pending.some((r) => r.reason === 'Link the fragrance' || r.reason.startsWith('Format "')) ? 'New from Shopify — link here' : 'New from Shopify — fix on the store'} color="#fbbf24" icon={<AlertTriangle size={14} />}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 14, lineHeight: 1.6 }}>
            These came from the MUSE store. Name, SKU, barcode and price come from Shopify;
            here you only say <strong>which oil</strong> and <strong>which bill of materials</strong>.
            A sale of a product without its oil is recorded but consumes nothing.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {Object.values(groups).map((g) => {
              const needsOil = g.rows.some((r) => r.reason === 'Link the fragrance')
              const formatRows = g.rows.filter((r) => r.reason.startsWith('Format "'))
              const others = g.rows.filter((r) => r.reason !== 'Link the fragrance' && !r.reason.startsWith('Format "'))
              const k = g.shopify_product_id
              return (
                <div key={k} style={{ padding: '12px 14px', background: 'var(--surface-2)', border: '1px solid rgba(251,191,36,0.35)', borderRadius: 8 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)' }}>
                    {g.product_title} <span style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase', marginLeft: 6 }}>{g.collection}</span>
                  </div>
                  {needsOil && (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 }}>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)', minWidth: 160 }}>
                        Fragrance for {g.rows.filter((r) => r.reason === 'Link the fragrance').map((r) => r.sku).join(', ')}
                      </span>
                      <div style={{ flex: 1 }}>
                        <SearchSelect value={pick[k]} onChange={(v) => setPick({ ...pick, [k]: v })}
                          options={oils.map((f) => ({ value: f.id, label: f.name, sub: f.code }))} placeholder="Choose the oil..." />
                      </div>
                      <button className="btn btn-primary" disabled={busy || !pick[k]}
                        onClick={() => run(() => axios.post('/api/muse-catalog/link-fragrance', { shopify_product_id: k, oil_id: pick[k] }, api()),
                          (d) => `Linked: ${d.linked.join(', ')}`)}>Link</button>
                    </div>
                  )}
                  {formatRows.map((r) => {
                    const fk = `${r.collection}:${r.format_name}`
                    return (
                      <div key={r.shopify_variant_id} style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 }}>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)', minWidth: 160 }}>Format "{r.format_name}" uses the recipe of</span>
                        <select value={pick[fk] || ''} onChange={(e) => setPick({ ...pick, [fk]: e.target.value })} style={{ flex: 1 }}>
                          <option value="">Choose a format…</option>
                          {masters.filter((m) => m.business_unit === r.collection).map((m) => <option key={m.id} value={m.id}>{m.product_code} — {m.name}</option>)}
                        </select>
                        <button className="btn btn-primary" disabled={busy || !pick[fk]}
                          onClick={() => run(() => axios.post('/api/muse-catalog/link-format', { collection: r.collection, format_name: r.format_name, master_id: Number(pick[fk]) }, api()),
                            (d) => `Format linked; ${d.created.length} product(s) created`)}>Link</button>
                      </div>
                    )
                  })}
                  {others.map((r) => (
                    <div key={r.shopify_variant_id} style={{ fontSize: 11, color: '#fbbf24', marginTop: 6 }}>
                      {r.variant_title && r.variant_title !== 'Default Title' ? `${r.variant_title}: ` : ''}{r.reason}
                    </div>
                  ))}
                </div>
              )
            })}
          </div>
          <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 12, lineHeight: 1.5 }}>
            A new format with no recipe yet: create its master and bill of materials first (Catalog / Bill of Materials), then link it here.
          </div>
        </Card>
      )}
      <div style={{ textAlign: 'right', marginTop: pending.length ? 8 : 0 }}>
        <button onClick={checkStore} disabled={busy} style={{ background: 'none', border: '1px solid rgba(232,234,242,0.25)', borderRadius: 6, color: 'var(--text-muted)', fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.1em', padding: '4px 10px', cursor: 'pointer' }}>
          {busy ? 'Reading the store… (up to 2 min)' : 'Check the MUSE store now'}
        </button>
      </div>
    </div>
  )
}

function Card({ title, color, icon, action, children }) {
  return (
    <div className="card" style={{ padding: 20 }}>
      <GlowingEffect spread={30} proximity={80} inactiveZone={0.1} borderWidth={1.5} />
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 16 }}>
        <h3 className="serif" style={{ fontSize: 17, fontWeight: 600, color: 'var(--text-primary)' }}>{title}</h3>
        {action && (
          <button onClick={action.onClick} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.14em', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}>
            {action.label} <ArrowRight size={12} />
          </button>
        )}
      </div>
      {children}
    </div>
  )
}

function Empty({ text, hint }) {
  return (
    <div style={{ textAlign: 'center', padding: '24px 16px', color: 'var(--text-muted)' }}>
      <div style={{ fontSize: 13, marginBottom: 4 }}>{text}</div>
      {hint && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{hint}</div>}
    </div>
  )
}

function OilTally({ n, label, color }) {
  return (
    <div>
      <div style={{ fontSize: 20, fontWeight: 700, color, lineHeight: 1.1 }}>{n}</div>
      <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>{label}</div>
    </div>
  )
}

// One oil per row: the scent, how many MUSE products depend on it, and the
// number. The dependant count is what turns "1000 ml" into something a person
// can act on — a 200 ml reed diffuser takes 50 ml of it.
function OilList({ rows, tone, heading, note, right }) {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: tone, flexShrink: 0 }} />
        <span style={{ fontSize: 11, fontWeight: 700, color: tone }}>{heading}</span>
        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>· {rows.length}</span>
      </div>
      <div style={{ fontSize: 10, color: 'var(--text-muted)', marginBottom: 8 }}>{note}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {rows.slice(0, 6).map((r) => (
          <div key={r.oil_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '8px 11px', background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</div>
              <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>
                {r.product_code} · {r.variant_count} product{r.variant_count === 1 ? '' : 's'} depend{r.variant_count === 1 ? 's' : ''} on it
              </div>
            </div>
            <div style={{ fontSize: 12, fontWeight: 700, color: tone, flexShrink: 0, fontFamily: 'monospace' }}>{right(r)}</div>
          </div>
        ))}
        {rows.length > 6 && (
          <div style={{ fontSize: 10, color: 'var(--text-muted)', textAlign: 'center', paddingTop: 2 }}>
            and {rows.length - 6} more
          </div>
        )}
      </div>
    </div>
  )
}

function QuickAction({ label, icon, color, onClick }) {
  return (
    <button onClick={onClick} style={{
      background: 'var(--surface-2)', border: '1px solid var(--border)',
      borderRadius: 8, padding: '9px 16px', color: 'var(--text-secondary)', fontSize: 12, fontWeight: 600,
      cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 7,
    }}
      onMouseEnter={e => e.currentTarget.style.borderColor = 'var(--border-h)'}
      onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--border)'}
    >
      {icon} {label}
    </button>
  )
}

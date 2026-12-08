import { useState } from 'react'
import { useLocation } from 'wouter'
import { useAuth } from '../SMModule.jsx'
import { COLLECTION_NAMES, activeCollection } from '../collection.js'
import DevelopmentNotice from './DevelopmentNotice.jsx'
import {
  LayoutDashboard, ShoppingBag, Factory, Package, Archive,
  BookOpen, ScanBarcode, Truck, RotateCcw,
  History, ScrollText, UserCog, LogOut, ChevronLeft, ChevronRight,
  Beaker, ClipboardList, Star, Tag, Box, FlaskConical,
  Sun, Moon, Send, FileText, AlertTriangle, Construction,
} from 'lucide-react'

function getInitialTheme() {
  if (typeof document === 'undefined') return 'dark'
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

// Sections with headers. Each section has items; headers render as small uppercase labels.
// D11 (owner, 2026-07-11): THREE views over this module, picked by tile —
//   'ops'  → Production & Operations (factory floor + warehouse + shared inventory)
//   'sm'   → The Atelier (B2B commercial, was Scented Merchandise)
//   'muse' → MUSE own brand (D7)
// Each section lists the views it appears in (default ['sm']).
const NAV_SECTIONS = [
  { views: ['ops'], items: [
    { path: '/', label: 'Dashboard', icon: LayoutDashboard, roles: ['root','admin','user'] },
  ]},
  { header: 'PRODUCTION', views: ['ops'], items: [
    { path: '/production-orders', label: 'Production Orders', icon: ShoppingBag, roles: ['root','admin','user'] },
    { path: '/manufacturing-queue', label: 'Manufacturing Queue', icon: Factory, roles: ['root','admin','user'] },
    { path: '/packing-records', label: 'Packing Records', icon: ClipboardList, roles: ['root','admin','user'] },
  ]},
  { header: 'OPERATIONS', views: ['ops'], items: [
    { path: '/barcode', label: 'Barcode Scanner', icon: ScanBarcode, roles: ['root','admin','user'] },
    { path: '/incoming-orders', label: 'Incoming Orders', icon: Truck, roles: ['root','admin','user'] },
    { path: '/external-processing', label: 'External Processing', icon: Send, roles: ['root','admin','user'] },
    { path: '/returns', label: 'Returns', icon: RotateCcw, roles: ['root','admin','user'] },
  ]},
  { header: 'SHARED INVENTORY', views: ['ops'], items: [
    { path: '/stock', label: 'Stock Management', icon: Archive, roles: ['root','admin','user'] },
  ]},
  { header: 'THE ATELIER', views: ['sm'], items: [
    // Clients and Major Clients removed from The Atelier (owner, 19 Nov 2026):
    // The Atelier will work like SA, from the store's orders by webhook, and
    // client details live in Shopify and the CRM, not here. The data is kept.
    { path: '/standard/catalog', label: 'Standard Catalog', icon: Tag, roles: ['root','admin','user'] },
    { path: '/bom-sm', label: 'Bill of Materials', icon: BookOpen, roles: ['root','admin','user'] },
    { path: '/fragrances', label: 'Fragrance Library', icon: FlaskConical, roles: ['root','admin','user'] },
    { path: '/sm-stock', label: 'Stock', icon: Package, roles: ['root','admin','user'] },
  ]},
  // The Atelier's products on the MUSE store (the 348 customiser variants): the
  // same screens as The Library and The Archive, listing The Atelier's own.
  { header: 'MUSE STORE PRODUCTS', views: ['sm'], items: [
    // The same dashboard as The Library and The Archive, listing The Atelier's own (owner, 8 Dec 2026).
    { path: '/muse', label: 'Dashboard', icon: Star, roles: ['root','admin','user'] },
    { path: '/muse/products', label: 'Catalog', icon: Star, roles: ['root','admin','user'] },
    { path: '/bom-muse', label: 'Bill of Materials', icon: BookOpen, roles: ['root','admin','user'] },
    { path: '/muse-stock', label: 'Stock', icon: Package, roles: ['root','admin','user'] },
  ]},
  // 'COLLECTION' is replaced by the open tile's name: The Library or The Archive.
  { header: 'COLLECTION', views: ['muse'], items: [
    { path: '/muse', label: 'Dashboard', icon: Star, roles: ['root','admin','user'] },
    { path: '/muse/products', label: 'Catalog', icon: Star, roles: ['root','admin','user'] },
    { path: '/fragrances', label: 'Fragrances', icon: FlaskConical, roles: ['root','admin','user'] },
    { path: '/bom-muse', label: 'Bill of Materials', icon: BookOpen, roles: ['root','admin','user'] },
    { path: '/muse-stock', label: 'Stock', icon: Package, roles: ['root','admin','user'] },
  ]},
  { header: 'HISTORY & ACTIVITY', views: ['ops','sm','muse','reports'], items: [
    // Centralized cross-system pages (SA + Scented + MUSE), admin/root only (owner 2026-07-28).
    { path: '/history', label: 'History', icon: History, roles: ['root','admin'] },
    { path: '/activity', label: 'Activity', icon: ScrollText, roles: ['root','admin'] },
    // Shopify sold it, no SA stock moved (2026-10-13) — the owner keeps data here.
    { path: '/unmatched-sales', label: 'Unmatched sales', icon: AlertTriangle, roles: ['root','admin'] },
    // The list answers "what happened"; this answers "how much was there, and
    // where did it go" — the question the owner could not get out of the list.
    // What needs a person today, SA and MUSE; also posted to Teams at 07:00 (reliability plan, phase 2).
    { path: '/daily-check', label: 'Daily check', icon: AlertTriangle, roles: ['root','admin'] },
    { path: '/statement', label: 'Statement', icon: FileText, roles: ['root','admin'] },
  ]},
  // SYSTEM section removed on the platform: user management is platform-level
  // (root reaches it from the Module Picker).
]

export default function Layout({ children }) {
  const [collapsed, setCollapsed] = useState(false)
  const [theme, setTheme] = useState(getInitialTheme)
  const [location, navigate] = useLocation()
  const { user, logout } = useAuth()

  // D7/D11: the active tile decides the view (and the sidebar brand) —
  //   OPS tile  → Production & Operations (factory/warehouse sections)
  //   MUSE tile → MU:SE mark + MUSE sections
  //   SM tile   → The Atelier brand + B2B sections
  const activeModule = typeof localStorage !== 'undefined' ? localStorage.getItem('platform_active_module') : null
  // The Archive opens the same MUSE screens as The Library (src/sm/collection.js).
  const activeView = activeModule === 'MUSE' || activeModule === 'ARCHIVE' ? 'muse' : activeModule === 'OPS' ? 'ops' : activeModule === 'REPORTS' ? 'reports' : 'sm'

  const sidebarWidth = collapsed ? 64 : 220

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    if (next === 'dark') document.documentElement.classList.add('dark')
    else document.documentElement.classList.remove('dark')
    try { localStorage.setItem('platform_theme', next) } catch {} // shared platform-wide key
  }

  return (
    <div style={{ display: 'flex', minHeight: '100vh', background: 'var(--bg)' }}>
      {/* Sidebar */}
      <div style={{
        width: sidebarWidth, minHeight: '100vh',
        background: 'var(--card-bg)',
        backdropFilter: 'blur(20px)',
        WebkitBackdropFilter: 'blur(20px)',
        borderRight: '1px solid var(--border)',
        display: 'flex', flexDirection: 'column',
        transition: 'width 0.2s ease, background 0.2s ease',
        position: 'fixed', top: 0, left: 0, bottom: 0, zIndex: 100,
        overflowX: 'hidden'
      }}>
        {/* Logo */}
        <div style={{
          padding: collapsed ? '20px 0' : '20px 16px',
          borderBottom: '1px solid var(--border)',
          display: 'flex', alignItems: 'center', justifyContent: collapsed ? 'center' : 'space-between',
          minHeight: 64
        }}>
          {!collapsed && (activeView === 'muse' || activeView === 'sm') && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {/* The three MUSE collections — The Library, The Archive and (since
                  19 Nov 2026, owner) The Atelier — carry the MU:SE mark */}
              <img src="/logos/muse-logo-parchment.svg" alt="MU:SE" className="theme-dark-only" style={{ height: 22, display: 'block' }} />
              <img src="/logos/muse-logo-wine.svg" alt="MU:SE" className="theme-light-only" style={{ height: 22, display: 'block' }} />
              <div style={{ fontSize: 8.5, fontWeight: 600, letterSpacing: '0.22em', textTransform: 'uppercase', color: 'var(--text-muted)' }}>
                {COLLECTION_NAMES[activeCollection()]}
              </div>
              {/* Same as the notice on every MUSE screen (DevelopmentNotice.jsx). */}
              <div title="This area is being built alongside the MUSE Shopify store, which is still being finalised."
                style={{ display: 'flex', alignItems: 'center', gap: 6, width: 'fit-content', marginTop: 2,
                  padding: '3px 8px', borderRadius: 6, fontSize: 10.5, fontWeight: 700, whiteSpace: 'nowrap',
                  color: 'var(--text-primary)', background: 'rgba(212,181,116,0.12)', border: '1px solid rgba(212,181,116,0.35)' }}>
                <Construction size={13} style={{ color: '#d4b574', flexShrink: 0 }} aria-hidden="true" />
                MUSE — in development
              </div>
            </div>
          )}
          {!collapsed && activeView === 'reports' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {/* Reports view — focused cross-system History & Activity (owner 2026-07-28) */}
              <div>
                <div className="serif" style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '0.02em', lineHeight: 1.1 }}>
                  History &amp; Activity
                </div>
                <div style={{ fontSize: 8.5, fontWeight: 600, letterSpacing: '0.22em', textTransform: 'uppercase', color: 'var(--text-muted)', marginTop: 3 }}>
                  Cross-system
                </div>
              </div>
            </div>
          )}
          {!collapsed && activeView === 'ops' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {/* OPS view (D11) — factory floor + warehouse over the same module */}
              <div>
                <div className="serif" style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '0.02em', lineHeight: 1.1 }}>
                  Production &amp; Operations
                </div>
                <div style={{ fontSize: 8.5, fontWeight: 600, letterSpacing: '0.22em', textTransform: 'uppercase', color: 'var(--text-muted)', marginTop: 3 }}>
                  Orders · Queue · Warehouse
                </div>
              </div>
            </div>
          )}
          {collapsed && (activeView === 'muse' || activeView === 'sm') && (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
              <img src="/logos/muse-colon-parchment.svg" alt="MU:SE" className="theme-dark-only" style={{ height: 22 }} />
              <img src="/logos/muse-colon-wine.svg" alt="MU:SE" className="theme-light-only" style={{ height: 22 }} />
              <Construction size={14} style={{ color: '#d4b574' }} aria-label="MUSE — in development">
                <title>MUSE — in development</title>
              </Construction>
            </div>
          )}
          {collapsed && activeView === 'ops' && (
            <div className="serif" style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '0.06em' }}>
              P&amp;O
            </div>
          )}
          <button
            onClick={() => setCollapsed(!collapsed)}
            style={{
              background: 'var(--surface-2)', border: '1px solid var(--border)',
              borderRadius: 6, padding: '4px 6px', cursor: 'pointer', color: 'var(--text-primary)',
              display: 'flex', alignItems: 'center'
            }}
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
          </button>
        </div>

        {/* Nav */}
        <nav style={{ flex: 1, padding: '8px 0', overflowY: 'auto' }}>
          {NAV_SECTIONS.map((section, sIdx) => {
            const sectionViews = section.views || ['sm']
            if (!sectionViews.includes(activeView)) return null
            // Filter items by role first to know if section has any visible items
            const visibleItems = section.items.filter(it => it.roles.includes(user?.role))
            if (visibleItems.length === 0) return null

            return (
              <div key={sIdx} style={{ marginBottom: 4 }}>
                {section.header && !collapsed && (
                  <div style={{
                    fontSize: 9, fontWeight: 800, color: 'var(--text-muted)',
                    letterSpacing: '0.12em', textTransform: 'uppercase',
                    padding: '12px 14px 4px',
                  }}>
                    {section.header === 'COLLECTION' ? COLLECTION_NAMES[activeCollection()] : section.header}
                  </div>
                )}
                {section.header && collapsed && sIdx > 0 && (
                  <div style={{ height: 1, background: 'var(--border)', margin: '6px 8px' }} />
                )}
                {visibleItems.map(item => {
                  // '/muse' (the dashboard) is matched exactly, like '/': as a prefix it
                  // also lit up under /muse/products and /muse-stock.
                  const isActive = location === item.path || (item.path !== '/' && item.path !== '/muse' && location.startsWith(item.path))
                  const Icon = item.icon

                  return (
                    <button
                      key={item.path}
                      onClick={() => navigate(item.path)}
                      title={collapsed ? item.label : undefined}
                      className={isActive ? 'nav-active-glow' : undefined}
                      style={{
                        width: '100%',
                        background: isActive
                          ? (theme === 'light' ? 'rgba(97,36,40,0.05)' : 'var(--accent-soft)')
                          : 'transparent',
                        border: 'none',
                        borderLeft: isActive ? '3px solid var(--accent)' : '3px solid transparent',
                        color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)',
                        padding: collapsed ? '10px 0' : '8px 14px',
                        display: 'flex', alignItems: 'center', gap: 10,
                        cursor: 'pointer', fontSize: 13, fontWeight: isActive ? 700 : 400,
                        justifyContent: collapsed ? 'center' : 'flex-start',
                        transition: 'all 0.15s ease',
                        whiteSpace: 'nowrap',
                        boxShadow: theme === 'dark' && isActive ? 'var(--shadow-glow)' : 'none',
                      }}
                      onMouseEnter={e => { if (!isActive) e.currentTarget.style.background = 'var(--surface-2)' }}
                      onMouseLeave={e => { if (!isActive) e.currentTarget.style.background = 'transparent' }}
                    >
                      <Icon size={16} style={{ flexShrink: 0, color: isActive ? 'var(--accent)' : undefined }} />
                      {!collapsed && item.label}
                    </button>
                  )
                })}
              </div>
            )
          })}
        </nav>

        {/* User / Logout */}
        <div style={{
          borderTop: '1px solid var(--border)',
          padding: collapsed ? '12px 0' : '12px 16px'
        }}>
          {!collapsed && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
              <div style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{user?.name}</div>
              <div style={{ textTransform: 'uppercase', fontSize: 10, color: 'var(--accent)', fontWeight: 700, letterSpacing: 1 }}>{user?.role}</div>
            </div>
          )}
          <button
            onClick={toggleTheme}
            title={collapsed ? (theme === 'dark' ? 'Light mode' : 'Dark mode') : undefined}
            style={{
              width: '100%', background: 'var(--surface-2)', border: '1px solid var(--border)',
              borderRadius: 6, color: 'var(--text-secondary)', padding: collapsed ? '8px 0' : '8px 12px',
              cursor: 'pointer', fontSize: 12, fontWeight: 600,
              display: 'flex', alignItems: 'center', gap: 8, justifyContent: collapsed ? 'center' : 'flex-start',
              marginBottom: 8,
            }}
          >
            {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            {!collapsed && (theme === 'dark' ? 'Light mode' : 'Dark mode')}
          </button>
          <button
            onClick={() => { localStorage.removeItem('platform_active_module'); window.location.href = '/' }}
            title={collapsed ? 'Switch System' : undefined}
            style={{
              width: '100%', background: 'rgba(37,99,235,0.1)', border: '1px solid rgba(37,99,235,0.25)',
              borderRadius: 6, color: '#60a5fa', padding: collapsed ? '8px 0' : '8px 12px',
              cursor: 'pointer', fontSize: 12, fontWeight: 600,
              display: 'flex', alignItems: 'center', gap: 8, justifyContent: collapsed ? 'center' : 'flex-start',
              marginBottom: 8,
            }}
          >
            <ChevronLeft size={14} />
            {!collapsed && 'Switch System'}
          </button>
          <button
            onClick={logout}
            title={collapsed ? 'Logout' : undefined}
            style={{
              width: '100%', background: 'rgba(220,38,38,0.1)', border: '1px solid rgba(220,38,38,0.2)',
              borderRadius: 6, color: '#f87171', padding: collapsed ? '8px 0' : '8px 12px',
              cursor: 'pointer', fontSize: 12, fontWeight: 600,
              display: 'flex', alignItems: 'center', gap: 8, justifyContent: collapsed ? 'center' : 'flex-start'
            }}
          >
            <LogOut size={14} />
            {!collapsed && 'Logout'}
          </button>
        </div>
      </div>

      {/* Main content */}
      <div style={{ flex: 1, marginLeft: sidebarWidth, transition: 'margin-left 0.2s ease', minHeight: '100vh' }}>
        {/* The three MUSE collections are still in development (owner, 19 Nov 2026). */}
        {(activeView === 'muse' || activeView === 'sm') && <DevelopmentNotice />}
        {children}
      </div>
    </div>
  )
}

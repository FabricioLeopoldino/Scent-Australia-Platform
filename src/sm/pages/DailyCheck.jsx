import { useState, useEffect } from 'react'
import { AlertTriangle, CheckCircle2, Send, RefreshCw } from 'lucide-react'
import axios from 'axios'
import { useToast, useAuth } from '../SMModule.jsx'

function api() { return { headers: { Authorization: `Bearer ${localStorage.getItem('platform_token')}` } } }

// Everything that needs a person, SA and MUSE, on one page (reliability plan,
// phase 2). The same list is posted to a Teams channel at 07:00 on warehouse days.
export default function DailyCheck() {
  const [check, setCheck] = useState(null)
  const [busy, setBusy] = useState(false)
  const { addToast } = useToast()
  const { user } = useAuth()

  async function load() {
    setBusy(true)
    try { setCheck((await axios.get('/api/platform/daily-check', api())).data) }
    catch { addToast('Could not load the daily check', 'error') }
    finally { setBusy(false) }
  }
  useEffect(() => { load() }, [])

  async function sendNow() {
    setBusy(true)
    try { const r = (await axios.post('/api/platform/daily-check/send', {}, api())).data; addToast(`Posted to ${r.to}`, 'success') }
    catch (e) { addToast(e.response?.data?.error || 'Not sent', 'error') }
    finally { setBusy(false) }
  }

  const open = check ? check.sections.filter((s) => s.count) : []
  return (
    <div style={{ padding: 28, maxWidth: 1100 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 20, gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h1 className="ed-title">Daily check</h1>
          <p className="ed-sub">What needs a person today, Scent Australia and MUSE. Also posted to Teams at 07:00 on warehouse days.</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={load} disabled={busy}><RefreshCw size={14} /> Refresh</button>
          {user?.role === 'root' && <button className="btn" onClick={sendNow} disabled={busy}><Send size={14} /> Post to Teams now</button>}
        </div>
      </div>

      {!check ? <div style={{ color: 'var(--text-muted)' }}>Loading…</div> : open.length === 0 ? (
        <div className="card" style={{ padding: 20, display: 'flex', gap: 10, alignItems: 'center' }}>
          <CheckCircle2 size={18} color="#4ade80" /> Nothing needs a look today.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {open.map((s) => (
            <div key={s.key} className="card" style={{ padding: 18 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <AlertTriangle size={15} color="#fbbf24" />
                <h3 className="serif" style={{ fontSize: 16, fontWeight: 600, color: 'var(--text-primary)' }}>{s.title}</h3>
                <span style={{ marginLeft: 'auto', fontSize: 12, fontWeight: 700, color: '#fbbf24' }}>{s.count}</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10 }}>{s.why}</div>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--text-primary)', lineHeight: 1.7 }}>
                {s.items.map((i, n) => <li key={n}>{i}</li>)}
              </ul>
            </div>
          ))}
        </div>
      )}
      {check && <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 14 }}>Built {new Date(check.generated_at).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne' })}</div>}
    </div>
  )
}

import { Component } from 'react';

// Without this, any error while drawing a screen left a blank page with no way
// out (14 Dec 2026: a decorative WebGL button blanked Stock Management). Now
// the person sees what happened and can reload or go back to the start.
export default class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Screen failed:', error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    const btn = { padding: '10px 18px', borderRadius: 8, border: '1px solid #334155', background: '#1e293b', color: '#f1f5f9', fontSize: 14, cursor: 'pointer' };
    return (
      <div role="alert" style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, color: '#e2e8f0', fontFamily: 'Inter, sans-serif' }}>
        <div style={{ maxWidth: 480, textAlign: 'center' }}>
          <h1 style={{ fontSize: 20, marginBottom: 8 }}>This screen could not be shown</h1>
          <p style={{ color: '#94a3b8', fontSize: 14, lineHeight: 1.6, marginBottom: 20 }}>
            Nothing was saved or lost. Reload the page. If it happens again, send Fabricio
            the page address and this message: <code style={{ color: '#fca5a5' }}>{String(this.state.error?.message || this.state.error).slice(0, 200)}</code>
          </p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
            <button style={btn} onClick={() => window.location.reload()}>Reload</button>
            <button style={btn} onClick={() => { window.location.href = '/'; }}>Back to start</button>
          </div>
        </div>
      </div>
    );
  }
}

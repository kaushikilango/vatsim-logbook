// Small building blocks shared by the Plan page tabs.
import { useEffect } from 'react'
import { useMap } from 'react-leaflet'

export const card = {
  background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8,
}

export const label = {
  color: 'var(--muted)', fontSize: 11, textTransform: 'uppercase',
  letterSpacing: '0.06em', fontWeight: 600,
}

export const input = {
  background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 6,
  color: 'var(--text)', padding: '7px 10px', fontSize: 13, outline: 'none', width: '100%',
}

export const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }

export function Card({ title, right, children, style }) {
  return (
    <div style={{ ...card, padding: '14px 16px', ...style }}>
      {(title || right) && (
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 12, gap: 8 }}>
          {title && <span style={label}>{title}</span>}
          <span style={{ marginLeft: 'auto' }}>{right}</span>
        </div>
      )}
      {children}
    </div>
  )
}

export function Button({ children, primary, small, style, ...rest }) {
  return (
    <button {...rest} style={{
      background: primary ? 'var(--accent)' : 'transparent',
      color: primary ? '#0d1117' : 'var(--text)',
      border: `1px solid ${primary ? 'var(--accent)' : 'var(--border)'}`,
      borderRadius: 6, padding: small ? '4px 10px' : '7px 14px',
      fontSize: small ? 12 : 13, fontWeight: 600,
      cursor: rest.disabled ? 'default' : 'pointer', opacity: rest.disabled ? 0.5 : 1,
      whiteSpace: 'nowrap', ...style,
    }}>{children}</button>
  )
}

export function Chip({ active, children, onClick, title }) {
  return (
    <button onClick={onClick} title={title} style={{
      background: active ? 'rgba(88,166,255,0.15)' : 'transparent',
      color: active ? 'var(--accent)' : 'var(--muted)',
      border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
      borderRadius: 999, padding: '3px 10px', fontSize: 12, cursor: 'pointer',
      whiteSpace: 'nowrap',
    }}>{children}</button>
  )
}

export function Badge({ children, color = 'var(--muted)', title }) {
  return (
    <span title={title} style={{
      display: 'inline-block', fontSize: 10, fontWeight: 700, letterSpacing: '0.04em',
      color, border: `1px solid ${color}`, borderRadius: 4, padding: '0 5px', lineHeight: '16px',
    }}>{children}</span>
  )
}

export function Stat({ label: l, value, sub }) {
  return (
    <div>
      <div style={{ ...label, fontSize: 10, marginBottom: 2 }}>{l}</div>
      <div style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.2 }}>{value ?? '—'}</div>
      {sub && <div style={{ color: 'var(--muted)', fontSize: 11 }}>{sub}</div>}
    </div>
  )
}

export const fmtMin = (m) => {
  if (m == null || isNaN(m)) return '—'
  const h = Math.floor(m / 60), mm = Math.round(m % 60)
  return h ? `${h}h ${String(mm).padStart(2, '0')}m` : `${mm}m`
}

export const fmtNum = (n) => (n == null || isNaN(n) ? '—' : Math.round(n).toLocaleString())

export const fmtAlt = (ft) => (ft == null ? '—'
  : ft >= 18000 ? `FL${String(Math.round(ft / 100)).padStart(3, '0')}` : `${Math.round(ft).toLocaleString()} ft`)

// Fit the map to a set of [lat, lng] points whenever `fitKey` changes, or
// when the map is shown again (Leaflet can't measure a hidden container, so a
// fit done while its tab was hidden lands in the wrong place).
export function FitBounds({ points, fitKey, visible = true, padding = 40 }) {
  const map = useMap()
  useEffect(() => {
    if (!visible || !points?.length) return
    const t = setTimeout(() => {
      map.invalidateSize()
      if (points.length === 1) map.setView(points[0], 7)
      else map.fitBounds(points, { padding: [padding, padding], maxZoom: 9 })
    }, 0)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey, visible, map])
  return null
}

// Block-time colour scale: one blue hue, dim (near) → bright (far) so the
// farthest destinations stand out against the dark basemap.
const RAMP = ['#1757ac', '#1b64be', '#2370cd', '#338ced', '#6aabf1', '#9dc8f7', '#cce3fd']
export function timeColor(t, min, max) {
  if (max <= min) return RAMP[3]
  const f = Math.min(1, Math.max(0, (t - min) / (max - min)))
  return RAMP[Math.round(f * (RAMP.length - 1))]
}
export const TIME_RAMP = RAMP

// Route-leg colours for the planner (categorical, by segment kind).
export const KIND_COLOR = {
  sid: '#3fb950', awy: '#58a6ff', star: '#a78bfa', dct: '#8b949e', apt: '#e6edf3',
}
export const KIND_LABEL = { sid: 'SID', awy: 'Airway', star: 'STAR', dct: 'Direct' }

// ATIS for one airport: the VATSIM controller ATIS when one is online,
// otherwise the real-world D-ATIS (US airports). Refreshes every minute.
import { useEffect, useState } from 'react'
import { api } from '../api'

const SOURCE = {
  vatsim: { label: 'VATSIM', color: '#3fb950', title: 'Controller ATIS on the VATSIM network' },
  real:   { label: 'REAL D-ATIS', color: '#58a6ff', title: 'Real-world digital ATIS (atis.info) — not VATSIM' },
}
const TYPE = { arr: 'ARR', dep: 'DEP', combined: null }
const PREVIEW = 110

const pre = {
  fontSize: 10, color: 'var(--muted)', background: '#0d1117',
  padding: '6px 8px', borderRadius: 6, border: '1px solid var(--border)',
  margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.6,
  fontFamily: 'monospace',
}

function Entry({ e, src }) {
  const [open, setOpen] = useState(false)
  const long = e.text.length > PREVIEW
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {e.code && (
          <span style={{
            fontWeight: 800, fontSize: 13, width: 20, height: 20, lineHeight: '20px', textAlign: 'center',
            borderRadius: 4, background: src.color + '22', color: src.color, border: `1px solid ${src.color}55`,
          }} title={`Information ${e.code}`}>{e.code}</span>
        )}
        <span title={src.title} style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.05em', color: src.color }}>{src.label}</span>
        {TYPE[e.type] && <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--muted)' }}>{TYPE[e.type]}</span>}
        {e.frequency && <span style={{ fontSize: 10, color: 'var(--muted)', marginLeft: 'auto' }}>{e.frequency}</span>}
      </div>
      <pre style={{ ...pre, cursor: long ? 'pointer' : 'default' }} onClick={() => long && setOpen(o => !o)}
        title={long ? (open ? 'Click to collapse' : 'Click to read the full ATIS') : undefined}>
        {open || !long ? e.text : `${e.text.slice(0, PREVIEW).trimEnd()}… `}
        {long && <span style={{ color: 'var(--accent)' }}>{open ? ' ▴ less' : '▾ more'}</span>}
      </pre>
    </div>
  )
}

export default function AtisBlock({ icao }) {
  const [data, setData] = useState(null)

  useEffect(() => {
    if (!icao) return
    let live = true
    setData(null)
    const load = () => api.atis(icao).then(d => live && setData(d)).catch(() => live && setData({ entries: [] }))
    load()
    const t = setInterval(load, 60000)
    return () => { live = false; clearInterval(t) }
  }, [icao])

  if (!data) return <p style={{ color: 'var(--muted)', fontSize: 11, margin: 0 }}>Loading ATIS…</p>
  if (!data.entries.length) return <p style={{ color: 'var(--muted)', fontSize: 11, margin: 0 }}>No ATIS on VATSIM or real-world D-ATIS</p>
  const src = SOURCE[data.source]
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {data.entries.map((e, i) => <Entry key={`${e.type}-${i}`} e={e} src={src} />)}
    </div>
  )
}

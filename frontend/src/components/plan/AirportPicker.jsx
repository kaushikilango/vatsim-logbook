// Airport autocomplete: type a city, ICAO, IATA or airport name.
import { useEffect, useRef, useState } from 'react'
import { api } from '../../api'
import { input, mono } from './ui'

const SIZE = { large_airport: 'Large', medium_airport: 'Medium', small_airport: 'Small' }

export default function AirportPicker({ value, onChange, placeholder = 'City, ICAO or IATA', autoFocus }) {
  const [q, setQ] = useState('')
  const [results, setResults] = useState([])
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const boxRef = useRef(null)

  useEffect(() => {
    if (q.trim().length < 2) { setResults([]); return }
    const t = setTimeout(() => {
      api.plan.search(q.trim()).then(r => { setResults(r); setHi(0) }).catch(() => setResults([]))
    }, 180)
    return () => clearTimeout(t)
  }, [q])

  useEffect(() => {
    const close = (e) => { if (!boxRef.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [])

  const pick = (a) => { onChange(a); setQ(''); setOpen(false) }

  const onKey = (e) => {
    if (!open || !results.length) return
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi(h => Math.min(results.length - 1, h + 1)) }
    if (e.key === 'ArrowUp')   { e.preventDefault(); setHi(h => Math.max(0, h - 1)) }
    if (e.key === 'Enter')     { e.preventDefault(); pick(results[hi]) }
    if (e.key === 'Escape')    setOpen(false)
  }

  return (
    <div ref={boxRef} style={{ position: 'relative' }}>
      <input
        style={input} autoFocus={autoFocus}
        value={open || !value ? q : ''}
        placeholder={value ? `${value.icao} · ${value.city || value.name}` : placeholder}
        onChange={e => { setQ(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKey}
      />
      {open && results.length > 0 && (
        <div style={{
          position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4, zIndex: 2000,
          background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 6,
          boxShadow: '0 8px 24px rgba(0,0,0,0.5)', maxHeight: 320, overflowY: 'auto',
        }}>
          {results.map((a, i) => (
            <div key={a.icao}
              onMouseDown={e => { e.preventDefault(); pick(a) }}
              onMouseEnter={() => setHi(i)}
              style={{
                padding: '7px 10px', cursor: 'pointer', display: 'flex', gap: 10, alignItems: 'baseline',
                background: i === hi ? 'rgba(88,166,255,0.12)' : 'transparent',
              }}>
              <span style={{ ...mono, fontWeight: 700, width: 42 }}>{a.icao}</span>
              <span style={{ ...mono, color: 'var(--muted)', width: 30, fontSize: 12 }}>{a.iata || ''}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{a.name}</div>
                <div style={{ color: 'var(--muted)', fontSize: 11 }}>
                  {[a.city, a.country].filter(Boolean).join(', ')} · {SIZE[a.type] || a.type}
                </div>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

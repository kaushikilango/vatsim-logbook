// "Where can I fly in N hours?" — destinations reachable from an origin,
// on a map with time rings, coloured by estimated block time.
import { Fragment, useEffect, useMemo, useState } from 'react'
import { MapContainer, TileLayer, CircleMarker, Polyline, Marker, Tooltip as LTooltip, useMap } from 'react-leaflet'
import L from 'leaflet'
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell } from 'recharts'
import 'leaflet/dist/leaflet.css'
import { api } from '../../api'
import { TILE_URL, TILE_ATTRIBUTION, TILE_SUBDOMAINS } from '../../utils/basemap'
import { rangeRing, greatCircle, unwrapLatLngs } from '../../utils/gc'
import AirportPicker from './AirportPicker'
import { Card, Chip, Badge, Button, FitBounds, label, input, mono, fmtMin, timeColor, TIME_RAMP } from './ui'

const TYPES = [
  ['large_airport', 'Large'], ['medium_airport', 'Medium'], ['small_airport', 'Small'],
]
const RADIUS = { large_airport: 5, medium_airport: 3.5, small_airport: 2.5 }
const PAGE = 150

const near = (lng, ref) => lng + 360 * Math.round((ref - lng) / 360)

function ringLabel(text, color) {
  return L.divIcon({
    className: '',
    html: `<span style="font:600 11px -apple-system,sans-serif;color:${color};background:rgba(13,17,23,.85);padding:1px 6px;border-radius:9px;border:1px solid ${color};white-space:nowrap">${text}</span>`,
    iconSize: null, iconAnchor: [14, 9],
  })
}

const originIcon = L.divIcon({
  className: '',
  html: '<div class="plan-origin"><span></span></div>',
  iconSize: [18, 18], iconAnchor: [9, 9],
})

// Leaflet measures its container once; tabs hide it, so re-measure on show.
function Resize({ visible }) {
  const map = useMap()
  useEffect(() => { if (visible) setTimeout(() => map.invalidateSize(), 0) }, [visible, map])
  return null
}

function DualRange({ min, max, step, lo, hi, onChange }) {
  const pct = (v) => ((v - min) / (max - min)) * 100
  return (
    <div className="dual-range">
      <div className="dual-range-track" />
      <div className="dual-range-fill" style={{ left: `${pct(lo)}%`, width: `${pct(hi) - pct(lo)}%` }} />
      <input type="range" min={min} max={max} step={step} value={lo} aria-label="Minimum flight time"
        onChange={e => onChange(Math.min(+e.target.value, hi - step), hi)} />
      <input type="range" min={min} max={max} step={step} value={hi} aria-label="Maximum flight time"
        onChange={e => onChange(lo, Math.max(+e.target.value, lo + step))} />
    </div>
  )
}

export default function Destinations({ aircraft, visible, origin, setOrigin, onPlan }) {
  const [acType, setAcType] = useState('A320')
  const [tasOverride, setTasOverride] = useState('')
  const [range, setRange] = useState([0, 3])
  const [types, setTypes] = useState(['large_airport', 'medium_airport'])
  const [scheduled, setScheduled] = useState(false)
  const [fitsRunway, setFitsRunway] = useState(true)
  const [atcOnly, setAtcOnly] = useState(false)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [hover, setHover] = useState(null)
  const [selected, setSelected] = useState(null)
  const [shown, setShown] = useState(PAGE)

  const ac = aircraft.find(a => a.icao === acType) || aircraft[0]
  const tas = +tasOverride || ac?.tas || 450
  const overhead = ac?.cat === 'piston' ? 15 : ac?.cat === 'turboprop' ? 25 : 30
  const [minH, maxH] = range

  useEffect(() => {
    if (!origin || !ac) return
    setLoading(true)
    const t = setTimeout(() => {
      api.plan.reachable({
        origin: origin.icao, min_h: minH, max_h: maxH, tas, overhead_min: overhead,
        types: types.join(','), scheduled, min_rwy: fitsRunway ? ac.rwy : 0,
      })
        .then(d => { setData(d); setError(null); setShown(PAGE) })
        .catch(e => setError(e.message))
        .finally(() => setLoading(false))
    }, 250)
    return () => clearTimeout(t)
  }, [origin, ac, minH, maxH, tas, overhead, types, scheduled, fitsRunway])

  useEffect(() => { setSelected(null) }, [origin])

  const airports = useMemo(() => {
    const list = data?.airports ?? []
    return atcOnly ? list.filter(a => a.atc.length) : list
  }, [data, atcOnly])

  const tMin = minH * 60, tMax = maxH * 60

  // Histogram: airports per 30-minute block-time band.
  const bins = useMemo(() => {
    const n = Math.max(1, Math.ceil((maxH - minH) * 2))
    const out = Array.from({ length: n }, (_, i) => {
      const from = minH * 60 + i * 30
      return { from, label: fmtMin(from), count: 0, color: timeColor(from + 15, tMin, tMax) }
    })
    for (const a of airports) {
      const i = Math.min(n - 1, Math.floor((a.block_min - minH * 60) / 30))
      if (i >= 0) out[i].count++
    }
    return out
  }, [airports, minH, maxH, tMin, tMax])

  const countries = useMemo(() => new Set(airports.map(a => a.iso_country)).size, [airports])
  const withAtc = useMemo(() => airports.filter(a => a.atc.length).length, [airports])

  // Rings: every whole hour inside the window, plus the window edges.
  const rings = useMemo(() => {
    if (!origin) return []
    const nmFor = (h) => ((h * 60 - overhead) / 60) * tas
    const hours = new Set()
    for (let h = Math.ceil(minH || 1); h < maxH; h++) hours.add(h)
    const out = [...hours].filter(h => h > minH && nmFor(h) > 0)
      .map(h => ({ h, nm: nmFor(h), kind: 'hour' }))
    if (minH > 0 && nmFor(minH) > 0) out.push({ h: minH, nm: nmFor(minH), kind: 'min' })
    if (nmFor(maxH) > 0) out.push({ h: maxH, nm: nmFor(maxH), kind: 'max' })
    return out.filter(r => r.nm < 10500).map(r => ({ ...r, pts: rangeRing(origin.lat, origin.lon, r.nm) }))
  }, [origin, minH, maxH, tas, overhead])

  const fitPoints = useMemo(() => {
    if (!origin) return []
    const outer = rings.find(r => r.kind === 'max')
    return outer ? outer.pts.filter((_, i) => i % 15 === 0) : [[origin.lat, origin.lon]]
  }, [origin, rings])

  const sel = selected && airports.find(a => a.icao === selected)
  const arc = sel && origin
    ? unwrapLatLngs(greatCircle([origin.lat, origin.lon], [sel.lat, sel.lon]))
    : null

  const toggleType = (t) => setTypes(ts => ts.includes(t) ? (ts.length > 1 ? ts.filter(x => x !== t) : ts) : [...ts, t])
  const groups = ['jet', 'turboprop', 'piston']

  return (
    <div className="plan-split">
      {/* ── Sidebar ─────────────────────────────────────────── */}
      <div className="plan-side">
        <div>
          <div style={{ ...label, marginBottom: 6 }}>Departing from</div>
          <AirportPicker value={origin} onChange={setOrigin} autoFocus={!origin} />
          {origin && (
            <div style={{ marginTop: 8, display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <span style={{ ...mono, fontSize: 20, fontWeight: 700 }}>{origin.icao}</span>
              <span style={{ color: 'var(--muted)', fontSize: 12, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {origin.name}{origin.city ? ` · ${origin.city}` : ''}
              </span>
            </div>
          )}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 92px', gap: 8 }}>
          <div>
            <div style={{ ...label, marginBottom: 6 }}>Aircraft</div>
            <select style={input} value={acType} onChange={e => { setAcType(e.target.value); setTasOverride('') }}>
              {groups.map(g => (
                <optgroup key={g} label={g[0].toUpperCase() + g.slice(1)}>
                  {aircraft.filter(a => a.cat === g).map(a => (
                    <option key={a.icao} value={a.icao}>{a.icao} · {a.name}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
          <div>
            <div style={{ ...label, marginBottom: 6 }}>TAS kt</div>
            <input style={input} type="number" min={60} max={600}
              placeholder={String(ac?.tas ?? '')} value={tasOverride}
              onChange={e => setTasOverride(e.target.value)} />
          </div>
        </div>

        <div>
          <div style={{ display: 'flex', alignItems: 'baseline', marginBottom: 2 }}>
            <span style={label}>Flight time</span>
            <span style={{ marginLeft: 'auto', fontWeight: 700, fontSize: 15 }}>
              {minH > 0 ? `${fmtMin(minH * 60)} – ` : 'up to '}{fmtMin(maxH * 60)}
            </span>
          </div>
          <DualRange min={0} max={24} step={0.25} lo={minH} hi={maxH} onChange={(a, b) => setRange([a, b])} />
          <div style={{ color: 'var(--muted)', fontSize: 11 }}>
            Block time at {tas} kt with {overhead} min taxi/climb allowance, still air.
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {TYPES.map(([t, l]) => <Chip key={t} active={types.includes(t)} onClick={() => toggleType(t)}>{l}</Chip>)}
          <Chip active={scheduled} onClick={() => setScheduled(s => !s)} title="Airports with scheduled airline service">Airline service</Chip>
          <Chip active={fitsRunway} onClick={() => setFitsRunway(s => !s)} title="Longest runway at least the aircraft's typical requirement">
            Runway ≥ {ac?.rwy?.toLocaleString()} ft
          </Chip>
          <Chip active={atcOnly} onClick={() => setAtcOnly(s => !s)} title="Destinations with VATSIM ATC online now">ATC online</Chip>
        </div>

        {error && <div style={{ color: 'var(--red)', fontSize: 12 }}>{error}</div>}

        {origin && data && (
          <Card style={{ padding: '12px 14px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginBottom: 10 }}>
              <div><div style={{ fontSize: 20, fontWeight: 700 }}>{airports.length.toLocaleString()}</div><div style={{ color: 'var(--muted)', fontSize: 11 }}>airports</div></div>
              <div><div style={{ fontSize: 20, fontWeight: 700 }}>{countries}</div><div style={{ color: 'var(--muted)', fontSize: 11 }}>countries</div></div>
              <div><div style={{ fontSize: 20, fontWeight: 700, color: withAtc ? 'var(--green)' : undefined }}>{withAtc}</div><div style={{ color: 'var(--muted)', fontSize: 11 }}>with ATC now</div></div>
            </div>
            <ResponsiveContainer width="100%" height={84}>
              <BarChart data={bins} margin={{ top: 0, right: 0, bottom: 0, left: 0 }} barCategoryGap={2}>
                <XAxis dataKey="label" hide />
                <YAxis hide />
                <Tooltip cursor={{ fill: 'rgba(255,255,255,0.04)' }}
                  contentStyle={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 6, fontSize: 12 }}
                  labelFormatter={(l, p) => p?.[0] ? `${fmtMin(p[0].payload.from)} – ${fmtMin(p[0].payload.from + 30)}` : l}
                  formatter={v => [v, 'airports']} />
                <Bar dataKey="count" radius={[3, 3, 0, 0]}>
                  {bins.map(b => <Cell key={b.from} fill={b.color} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
            <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--muted)', fontSize: 10, marginTop: 2 }}>
              <span>{fmtMin(minH * 60)}</span><span>block time</span><span>{fmtMin(maxH * 60)}</span>
            </div>
          </Card>
        )}

        {origin && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minHeight: 0 }}>
            {loading && !data && <div style={{ color: 'var(--muted)' }}>Searching…</div>}
            {data && !airports.length && <div style={{ color: 'var(--muted)', fontSize: 13 }}>No airports in this window — widen the time range or relax the filters.</div>}
            {airports.slice(0, shown).map(a => (
              <div key={a.icao}
                onMouseEnter={() => setHover(a.icao)} onMouseLeave={() => setHover(null)}
                onClick={() => setSelected(a.icao)}
                className="plan-row"
                style={{ background: selected === a.icao ? 'rgba(88,166,255,0.12)' : undefined }}>
                <span style={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, background: timeColor(a.block_min, tMin, tMax) }} />
                <span style={{ ...mono, fontWeight: 700, width: 40 }}>{a.icao}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', fontSize: 13 }}>{a.city || a.name}</div>
                  <div style={{ color: 'var(--muted)', fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {a.country} · {a.dist_nm.toLocaleString()} nm
                  </div>
                </span>
                <span style={{ display: 'flex', gap: 3 }}>
                  {a.atc.length > 0 && <Badge color="var(--green)" title={a.atc.join(', ')}>ATC</Badge>}
                  {a.traffic > 0 && <Badge title={`${a.traffic} VATSIM pilots filed to/from`}>{a.traffic}✈</Badge>}
                </span>
                <span style={{ fontWeight: 600, fontSize: 13, width: 58, textAlign: 'right' }}>{fmtMin(a.block_min)}</span>
              </div>
            ))}
            {airports.length > shown && (
              <Button small style={{ marginTop: 8 }} onClick={() => setShown(s => s + PAGE)}>
                Show more ({(airports.length - shown).toLocaleString()} left)
              </Button>
            )}
          </div>
        )}
      </div>

      {/* ── Map ─────────────────────────────────────────────── */}
      <div className="plan-map">
        {!origin && (
          <div className="plan-empty">
            <div style={{ fontSize: 28, marginBottom: 6 }}>Where can you get to?</div>
            <div style={{ color: 'var(--muted)' }}>Pick a departure city or airport to see everywhere within reach.</div>
          </div>
        )}
        <MapContainer center={[30, 0]} zoom={2} preferCanvas worldCopyJump={false}
          style={{ height: '100%', width: '100%' }}>
          <Resize visible={visible} />
          <TileLayer url={TILE_URL} attribution={TILE_ATTRIBUTION} subdomains={TILE_SUBDOMAINS} />
          <FitBounds points={fitPoints} visible={visible} fitKey={`${origin?.icao}|${maxH}|${tas}`} />

          {rings.map(r => {
            const color = r.kind === 'max' ? '#58a6ff' : r.kind === 'min' ? '#8b949e' : '#30363d'
            const north = r.pts[0]
            return (
              <Fragment key={`${r.kind}${r.h}`}>
                <Polyline positions={r.pts} pathOptions={{
                  color, weight: r.kind === 'hour' ? 1 : 2, opacity: 0.9,
                  dashArray: r.kind === 'min' ? '6 6' : r.kind === 'hour' ? '2 6' : null,
                }} interactive={false} />
                {north[0] < 84 && <Marker position={north} icon={ringLabel(fmtMin(r.h * 60), r.kind === 'hour' ? '#8b949e' : color)} interactive={false} />}
              </Fragment>
            )
          })}

          {arc && <Polyline positions={arc} pathOptions={{ color: '#f0883e', weight: 2 }} interactive={false} />}

          {origin && airports.map(a => {
            const isHover = hover === a.icao, isSel = selected === a.icao
            return (
              <CircleMarker key={a.icao}
                center={[a.lat, near(a.lon, origin.lon)]}
                radius={(RADIUS[a.type] || 3) + (isHover || isSel ? 3 : 0)}
                pathOptions={{
                  fillColor: timeColor(a.block_min, tMin, tMax), fillOpacity: 0.95,
                  color: a.atc.length ? '#3fb950' : '#0d1117',
                  weight: a.atc.length ? 2 : 1,
                }}
                eventHandlers={{ click: () => setSelected(a.icao), mouseover: () => setHover(a.icao), mouseout: () => setHover(null) }}>
                <LTooltip direction="top" offset={[0, -4]}>
                  <b>{a.icao}</b> {a.city || a.name} · {fmtMin(a.block_min)}
                </LTooltip>
              </CircleMarker>
            )
          })}

          {origin && <Marker position={[origin.lat, origin.lon]} icon={originIcon} zIndexOffset={1000} />}
        </MapContainer>

        {origin && data && (
          <div className="plan-legend">
            <span style={label}>Block time</span>
            <div style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', margin: '6px 0 3px', width: 160 }}>
              {TIME_RAMP.map(c => <span key={c} style={{ flex: 1, background: c }} />)}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--muted)' }}>
              <span>{fmtMin(tMin)}</span><span>{fmtMin(tMax)}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--muted)', marginTop: 6 }}>
              <span style={{ width: 10, height: 10, borderRadius: '50%', border: '2px solid #3fb950' }} /> VATSIM ATC online
            </div>
          </div>
        )}

        {sel && (
          <div className="plan-selected">
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <span style={{ ...mono, fontWeight: 700, fontSize: 18 }}>{origin.icao}</span>
              <span style={{ color: 'var(--muted)' }}>→</span>
              <span style={{ ...mono, fontWeight: 700, fontSize: 18 }}>{sel.icao}</span>
              <button onClick={() => setSelected(null)} aria-label="Close"
                style={{ marginLeft: 'auto', background: 'none', border: 0, color: 'var(--muted)', cursor: 'pointer', fontSize: 16 }}>×</button>
            </div>
            <div style={{ fontSize: 13, marginBottom: 10 }}>{sel.name}<span style={{ color: 'var(--muted)' }}> · {[sel.city, sel.country].filter(Boolean).join(', ')}</span></div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, auto)', gap: 14, marginBottom: 10 }}>
              <div><div style={{ ...label, fontSize: 10 }}>Block</div><b>{fmtMin(sel.block_min)}</b></div>
              <div><div style={{ ...label, fontSize: 10 }}>Distance</div><b>{sel.dist_nm.toLocaleString()} nm</b></div>
              <div><div style={{ ...label, fontSize: 10 }}>Heading</div><b>{String(sel.bearing).padStart(3, '0')}°</b></div>
              <div><div style={{ ...label, fontSize: 10 }}>Runway</div><b>{sel.rwy_ft ? `${sel.rwy_ft.toLocaleString()} ft` : '—'}</b></div>
            </div>
            {(sel.atc.length > 0 || sel.traffic > 0) && (
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 10 }}>
                {sel.atc.map(p => <Badge key={p} color="var(--green)">{p}</Badge>)}
                {sel.traffic > 0 && <Badge>{sel.traffic} pilots filed</Badge>}
              </div>
            )}
            <Button primary style={{ width: '100%' }} onClick={() => onPlan(origin, sel, acType)}>Plan this flight →</Button>
          </div>
        )}
      </div>
    </div>
  )
}

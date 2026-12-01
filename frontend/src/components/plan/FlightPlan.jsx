// Flight planner: build a plan in-house (FAA CIFP airways, US) or pull the
// latest SimBrief OFP (worldwide, Navigraph AIRAC) and show either the same way.
import { useEffect, useMemo, useState } from 'react'
import { MapContainer, TileLayer, Polyline, CircleMarker, Tooltip as LTooltip } from 'react-leaflet'
import {
  Area, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, ReferenceLine, Scatter, ComposedChart,
} from 'recharts'
import 'leaflet/dist/leaflet.css'
import { api } from '../../api'
import { TILE_URL, TILE_ATTRIBUTION, TILE_SUBDOMAINS } from '../../utils/basemap'
import { greatCircle, unwrapLatLngs } from '../../utils/gc'
import AirportPicker from './AirportPicker'
import RealFlights from './RealFlights'
import {
  Card, Button, Badge, Stat, FitBounds, label, input, mono, card,
  fmtMin, fmtNum, fmtAlt, KIND_COLOR, KIND_LABEL,
} from './ui'

const SB_KEY = 'plan.simbriefUser'
const store = {
  get: (k) => { try { return localStorage.getItem(k) || '' } catch { return '' } },
  set: (k, v) => { try { localStorage.setItem(k, v) } catch { /* private mode */ } },
}

const num = (x) => { const v = parseFloat(x); return isNaN(v) ? null : v }

export function simbriefDispatchUrl({ orig, dest, type, route, cruiseFt }) {
  const p = { orig, dest, type }
  if (route && route !== 'DCT') p.route = route
  if (cruiseFt) p.fl = cruiseFt
  return 'https://dispatch.simbrief.com/options/custom?' + new URLSearchParams(p)
}

function constraintText(l) {
  if (l.alt1 == null) return ''
  const a = l.alt1.toLocaleString()
  if (l.alt_desc === '+') return `at or above ${a}`
  if (l.alt_desc === '-') return `at or below ${a}`
  if (l.alt_desc === 'B' && l.alt2 != null) return `${l.alt2.toLocaleString()} – ${a}`
  return `at ${a}`
}

// ── Normalisers: both sources become one view model ───────────────────────

function fromInhouse(r) {
  const t = r.times, f = r.fuel
  return {
    source: r.source,
    sourceLabel: r.source === 'cifp' ? 'FAA CIFP airways' : 'Direct routing',
    airac: r.source === 'cifp' ? r.airac : null,
    orig: r.orig, dest: r.dest,
    aircraftLabel: `${r.aircraft.icao} · ${r.aircraft.name}`,
    aircraftType: r.aircraft.icao,
    tas: r.aircraft.tas,
    route: r.route,
    distance_nm: r.distance_nm, gc_nm: r.gc_nm,
    cruise_ft: r.cruise_ft,
    block_min: t.block, air_min: t.air,
    legs: r.legs.map(l => ({ ...l, constraint: constraintText(l) })),
    profile: r.profile,
    timeline: [
      { label: 'Taxi out', min: t.taxi_out, color: '#6e7681' },
      { label: 'Climb', min: t.climb, color: '#3fb950' },
      { label: 'Cruise', min: t.cruise, color: '#58a6ff' },
      { label: 'Descent', min: t.descent, color: '#a78bfa' },
      { label: 'Taxi in', min: t.taxi_in, color: '#6e7681' },
    ],
    fuel: {
      units: 'kg',
      rows: [
        { label: 'Trip', value: f.trip, color: '#58a6ff' },
        { label: 'Contingency 5%', value: f.contingency, color: '#a78bfa' },
        { label: 'Alternate (30 min)', value: f.alternate, color: '#f0883e' },
        { label: 'Final reserve', value: f.reserve, color: '#fbbf24' },
        { label: 'Taxi', value: f.taxi, color: '#6e7681' },
      ],
      takeoff: f.takeoff, ramp: f.ramp, landing: f.landing,
    },
    estimate: true,
    notes: r.notes,
    sid: r.sid, star: r.star,
    simbriefUrl: r.simbrief_url,
    links: [],
  }
}

function fromSimbrief(s) {
  const o = s.origin, d = s.destination
  const orig = { icao: o.icao_code, name: o.name, lat: num(o.pos_lat), lon: num(o.pos_long), elevation_ft: num(o.elevation), rwy: o.plan_rwy }
  const dest = { icao: d.icao_code, name: d.name, lat: num(d.pos_lat), lon: num(d.pos_long), elevation_ft: num(d.elevation), rwy: d.plan_rwy }
  const total = s.navlog.length ? s.navlog[s.navlog.length - 1].cum_nm : 0
  const legs = [
    { ident: orig.icao, lat: orig.lat, lon: orig.lon, via: null, kind: 'apt', leg_nm: 0, cum_nm: 0, alt_ft: orig.elevation_ft },
    ...s.navlog.map((f, i) => ({
      ident: f.ident, name: f.name, lat: f.lat, lon: f.lon, via: f.via,
      kind: i === s.navlog.length - 1 && f.ident === dest.icao ? 'apt'
        : f.via === 'DCT' ? 'dct'
        : f.sid_star ? (f.cum_nm < total / 2 ? 'sid' : 'star') : 'awy',
      leg_nm: f.leg_nm, cum_nm: f.cum_nm, alt_ft: f.alt_ft,
      wind: f.wind_dir != null && f.wind_spd != null ? `${String(Math.round(f.wind_dir)).padStart(3, '0')}/${Math.round(f.wind_spd)}` : '',
      oat: f.oat, fuel: f.fuel_onboard, time_total: f.time_total, stage: f.stage,
    })),
  ]
  const tocFix = s.navlog.find(f => f.ident === 'TOC')
  const todFix = s.navlog.find(f => f.ident === 'TOD')
  const air = (num(s.times.est_time_enroute) ?? 0) / 60
  const taxiOut = (num(s.times.taxi_out) ?? 0) / 60, taxiIn = (num(s.times.taxi_in) ?? 0) / 60
  const climb = tocFix?.time_total ? tocFix.time_total / 60 : null
  const descent = todFix?.time_total ? air - todFix.time_total / 60 : null
  const cruise = climb != null && descent != null ? air - climb - descent : null
  const f = s.fuel
  const units = (s.params.units || 'kgs').replace(/s$/, '')
  const weightRows = [
    ['ZFW', s.weights.est_zfw, s.weights.max_zfw],
    ['TOW', s.weights.est_tow, s.weights.max_tow],
    ['LDW', s.weights.est_ldw, s.weights.max_ldw],
  ].filter(([, v]) => v != null)
  return {
    source: 'simbrief',
    sourceLabel: 'SimBrief OFP',
    airac: s.params.airac,
    orig, dest,
    aircraftLabel: [s.aircraft.icaocode, s.aircraft.name, s.aircraft.reg].filter(Boolean).join(' · '),
    aircraftType: s.aircraft.icaocode,
    tas: num(s.general.cruise_tas),
    callsign: s.atc.callsign,
    route: s.general.route,
    distance_nm: num(s.general.route_distance), gc_nm: num(s.general.gc_distance),
    cruise_ft: num(s.general.initial_altitude),
    stepclimb: s.general.stepclimb_string,
    block_min: (num(s.times.est_block) ?? 0) / 60, air_min: air,
    legs,
    profile: [
      { d: 0, alt: orig.elevation_ft ?? 0, label: orig.icao },
      ...(tocFix ? [{ d: tocFix.cum_nm, alt: tocFix.alt_ft, label: 'T/C' }] : []),
      ...(todFix ? [{ d: todFix.cum_nm, alt: todFix.alt_ft, label: 'T/D' }] : []),
      { d: total, alt: dest.elevation_ft ?? 0, label: dest.icao },
    ],
    timeline: cruise != null ? [
      { label: 'Taxi out', min: taxiOut, color: '#6e7681' },
      { label: 'Climb', min: climb, color: '#3fb950' },
      { label: 'Cruise', min: cruise, color: '#58a6ff' },
      { label: 'Descent', min: descent, color: '#a78bfa' },
      { label: 'Taxi in', min: taxiIn, color: '#6e7681' },
    ] : [
      { label: 'Taxi out', min: taxiOut, color: '#6e7681' },
      { label: 'Airborne', min: air, color: '#58a6ff' },
      { label: 'Taxi in', min: taxiIn, color: '#6e7681' },
    ],
    fuel: {
      units,
      rows: [
        { label: 'Trip', value: num(f.enroute_burn), color: '#58a6ff' },
        { label: 'Contingency', value: num(f.contingency), color: '#a78bfa' },
        { label: 'Alternate', value: num(f.alternate_burn), color: '#f0883e' },
        { label: 'Final reserve', value: num(f.reserve), color: '#fbbf24' },
        { label: 'Extra', value: num(f.extra), color: '#79c0ff' },
        { label: 'Taxi', value: num(f.taxi), color: '#6e7681' },
      ].filter(r => r.value),
      takeoff: num(f.plan_takeoff), ramp: num(f.plan_ramp), landing: num(f.plan_landing),
    },
    weights: weightRows.length ? { units, rows: weightRows } : null,
    pax: num(s.weights.pax_count),
    estimate: false,
    notes: [],
    alternate: s.alternate?.icao_code,
    metar: { orig: o.metar, dest: d.metar },
    simbriefUrl: null,
    links: [
      s.pdf && { label: 'OFP PDF', href: s.pdf },
      s.vatsim_prefile && { label: 'Prefile on VATSIM', href: s.vatsim_prefile },
    ].filter(Boolean),
    generated: num(s.params.time_generated),
  }
}

// ── Pieces ────────────────────────────────────────────────────────────────

function RouteMap({ plan, visible }) {
  // Unwrap once across the whole route so dateline crossings stay continuous,
  // then split into coloured segments by leg kind. Long legs follow the
  // great circle instead of a Mercator straight line.
  const { segments, fixes, all } = useMemo(() => {
    const legs = plan.legs.filter(l => l.lat != null && l.lon != null)
    const segs = [], pts = []
    let prevLon = null
    const fix = (l) => {
      const lon = prevLon == null ? l.lon : l.lon + 360 * Math.round((prevLon - l.lon) / 360)
      prevLon = lon
      return [l.lat, lon]
    }
    const fixed = legs.map(l => ({ ...l, pos: fix(l) }))
    for (let i = 1; i < fixed.length; i++) {
      const a = fixed[i - 1], b = fixed[i]
      const long = Math.abs(a.pos[0] - b.pos[0]) + Math.abs(a.pos[1] - b.pos[1]) > 3
      let line = long ? unwrapLatLngs(greatCircle(a.pos, b.pos, 32)) : [a.pos, b.pos]
      if (long) { const shift = a.pos[1] - line[0][1]; line = line.map(([la, lo]) => [la, lo + shift]) }
      segs.push({ kind: b.kind === 'apt' ? (a.kind === 'apt' ? 'dct' : a.kind === 'star' ? 'star' : 'dct') : b.kind, line })
      pts.push(...line)
    }
    return { segments: segs, fixes: fixed, all: pts.length ? pts : fixed.map(f => f.pos) }
  }, [plan])

  const labelled = fixes.length <= 45
  return (
    <MapContainer center={[30, 0]} zoom={3} style={{ height: '100%', width: '100%' }}>
      <TileLayer url={TILE_URL} attribution={TILE_ATTRIBUTION} subdomains={TILE_SUBDOMAINS} />
      <FitBounds points={all} visible={visible} fitKey={plan.route + plan.orig.icao + plan.dest.icao + plan.source} />
      {segments.map((s, i) => (
        <Polyline key={i} positions={s.line} pathOptions={{
          color: KIND_COLOR[s.kind] || '#58a6ff', weight: 3, opacity: 0.95,
          dashArray: s.kind === 'dct' ? '6 6' : null,
        }} />
      ))}
      {fixes.map((f, i) => (
        <CircleMarker key={i} center={f.pos}
          radius={f.kind === 'apt' ? 6 : 3}
          pathOptions={{ color: '#0d1117', weight: 2, fillColor: f.kind === 'apt' ? '#e6edf3' : (KIND_COLOR[f.kind] || '#58a6ff'), fillOpacity: 1 }}>
          <LTooltip direction="top" offset={[0, -4]} permanent={f.kind === 'apt' || (labelled && f.kind !== 'sid' && f.kind !== 'star')}
            className="fix-label">
            {f.ident}
          </LTooltip>
        </CircleMarker>
      ))}
    </MapContainer>
  )
}

function StackBar({ rows, total, fmt }) {
  return (
    <>
      <div style={{ display: 'flex', gap: 2, height: 14, borderRadius: 4, overflow: 'hidden', marginBottom: 10 }}>
        {rows.filter(r => r.value > 0).map(r => (
          <span key={r.label} title={`${r.label}: ${fmt(r.value)}`}
            style={{ flex: r.value / total, background: r.color, minWidth: 3 }} />
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', rowGap: 4, fontSize: 13 }}>
        {rows.map(r => (
          <FragmentRow key={r.label} r={r} fmt={fmt} />
        ))}
      </div>
    </>
  )
}

function FragmentRow({ r, fmt }) {
  return (
    <>
      <span style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--muted)' }}>
        <span style={{ width: 10, height: 10, borderRadius: 2, background: r.color, flexShrink: 0 }} />{r.label}
      </span>
      <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{fmt(r.value)}</span>
    </>
  )
}

function ProfileChart({ plan }) {
  // One merged series on a numeric distance axis: `prof` draws the profile
  // area (connectNulls interpolates between points), `fix` places the dots.
  const data = useMemo(() => {
    const useLegsForArea = plan.source === 'simbrief' || plan.profile.length < 3
    const rows = plan.legs.filter(l => l.cum_nm != null && l.alt_ft != null).map(l => ({
      d: l.cum_nm, label: l.ident, kind: l.kind,
      fix: l.kind !== 'apt' ? l.alt_ft : null,
      prof: useLegsForArea ? l.alt_ft : null,
      alt: l.alt_ft,
    }))
    if (!useLegsForArea) {
      for (const p of plan.profile) rows.push({ d: p.d, label: p.label, prof: p.alt, fix: null, alt: p.alt })
    }
    return rows.sort((a, b) => a.d - b.d)
  }, [plan])
  const toc = plan.profile.find(p => p.label === 'T/C'), tod = plan.profile.find(p => p.label === 'T/D')

  return (
    <ResponsiveContainer width="100%" height={200}>
      <ComposedChart data={data} margin={{ top: 16, right: 16, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id="profFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#58a6ff" stopOpacity={0.35} />
            <stop offset="100%" stopColor="#58a6ff" stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke="#21262d" vertical={false} />
        <XAxis type="number" dataKey="d" domain={[0, 'dataMax']} tick={{ fill: '#8b949e', fontSize: 10 }}
          tickFormatter={v => `${Math.round(v)} nm`} />
        <YAxis type="number" tick={{ fill: '#8b949e', fontSize: 10 }} width={52}
          tickFormatter={v => (v >= 18000 ? `FL${Math.round(v / 100)}` : `${Math.round(v / 1000)}k`)} />
        <Tooltip cursor={{ stroke: '#30363d' }}
          content={({ active, payload }) => {
            const p = active && payload?.[0]?.payload
            if (!p) return null
            return (
              <div style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 6, fontSize: 12, padding: '6px 10px' }}>
                {p.label && <div style={{ fontWeight: 700 }}>{p.label}</div>}
                <div>{fmtAlt(p.alt)} · {Math.round(p.d)} nm</div>
              </div>
            )
          }} />
        <Area dataKey="prof" type="linear" connectNulls stroke="#58a6ff" strokeWidth={2} fill="url(#profFill)" isAnimationActive={false} />
        <Scatter dataKey="fix" isAnimationActive={false} shape={(props) => (
          props.payload.fix == null ? null :
          <circle cx={props.cx} cy={props.cy} r={3} fill={KIND_COLOR[props.payload.kind] || '#58a6ff'} stroke="#0d1117" strokeWidth={1.5} />
        )} />
        {toc && <ReferenceLine x={toc.d} stroke="#3fb950" strokeDasharray="3 4" label={{ value: 'T/C', fill: '#3fb950', fontSize: 10, position: 'top' }} />}
        {tod && <ReferenceLine x={tod.d} stroke="#a78bfa" strokeDasharray="3 4" label={{ value: 'T/D', fill: '#a78bfa', fontSize: 10, position: 'top' }} />}
      </ComposedChart>
    </ResponsiveContainer>
  )
}

const th = { padding: '6px 10px', textAlign: 'left', color: 'var(--muted)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em', borderBottom: '1px solid var(--border)', fontWeight: 500, whiteSpace: 'nowrap' }
const td = { padding: '6px 10px', borderBottom: '1px solid #21262d', fontSize: 13, whiteSpace: 'nowrap' }

function Navlog({ plan }) {
  const sb = plan.source === 'simbrief'
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th style={th}>Fix</th><th style={th}>Via</th>
            <th style={{ ...th, textAlign: 'right' }}>Leg</th><th style={{ ...th, textAlign: 'right' }}>Total</th>
            <th style={{ ...th, textAlign: 'right' }}>Altitude</th>
            {sb ? <>
              <th style={{ ...th, textAlign: 'right' }}>Wind</th><th style={{ ...th, textAlign: 'right' }}>OAT</th>
              <th style={{ ...th, textAlign: 'right' }}>Fuel</th><th style={{ ...th, textAlign: 'right' }}>ETE</th>
            </> : <th style={th}>Constraint</th>}
          </tr>
        </thead>
        <tbody>
          {plan.legs.map((l, i) => (
            <tr key={i}>
              <td style={td}>
                <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', marginRight: 8, background: KIND_COLOR[l.kind] || '#58a6ff' }} />
                <span style={{ ...mono, fontWeight: 600 }}>{l.ident}</span>
                {l.name && l.name !== l.ident && <span style={{ color: 'var(--muted)', fontSize: 11, marginLeft: 6 }}>{l.name}</span>}
              </td>
              <td style={{ ...td, ...mono, color: l.kind === 'awy' ? 'var(--accent)' : 'var(--muted)' }}>{l.via || ''}</td>
              <td style={{ ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{i ? fmtNum(l.leg_nm) : ''}</td>
              <td style={{ ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{fmtNum(l.cum_nm)}</td>
              <td style={{ ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{fmtAlt(l.alt_ft)}</td>
              {sb ? <>
                <td style={{ ...td, textAlign: 'right', ...mono }}>{l.wind}</td>
                <td style={{ ...td, textAlign: 'right' }}>{l.oat != null ? `${Math.round(l.oat)}°` : ''}</td>
                <td style={{ ...td, textAlign: 'right' }}>{fmtNum(l.fuel)}</td>
                <td style={{ ...td, textAlign: 'right' }}>{l.time_total != null ? fmtMin(l.time_total / 60) : ''}</td>
              </> : <td style={{ ...td, color: 'var(--muted)', fontSize: 12 }}>{l.constraint}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function CopyButton({ text }) {
  const [done, setDone] = useState(false)
  return (
    <Button small onClick={() => {
      navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500) })
    }}>{done ? 'Copied ✓' : 'Copy'}</Button>
  )
}

function PlanView({ plan, visible }) {
  const fuelTotal = plan.fuel.rows.reduce((s, r) => s + (r.value || 0), 0)
  const timeTotal = plan.timeline.reduce((s, r) => s + (r.min || 0), 0)
  const u = plan.fuel.units
  const kinds = [...new Set(plan.legs.map(l => l.kind))].filter(k => KIND_LABEL[k])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Header */}
      <div style={{ ...card, padding: '18px 20px', background: 'linear-gradient(135deg, rgba(88,166,255,0.10), rgba(167,139,250,0.06) 60%, var(--surface))' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' }}>
          <div>
            <div style={{ ...mono, fontSize: 30, fontWeight: 800, lineHeight: 1 }}>{plan.orig.icao}</div>
            <div style={{ color: 'var(--muted)', fontSize: 12, maxWidth: 220 }}>{plan.orig.name}{plan.orig.rwy ? ` · RWY ${plan.orig.rwy}` : ''}</div>
          </div>
          <div style={{ flex: '1 1 120px', minWidth: 120, position: 'relative', height: 24 }}>
            <div style={{ position: 'absolute', top: 11, left: 0, right: 0, borderTop: '2px dashed var(--border)' }} />
            <div style={{ position: 'absolute', left: '50%', top: 0, transform: 'translateX(-50%)', background: 'var(--surface)', padding: '0 8px', color: 'var(--accent)', fontSize: 16 }}>✈</div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ ...mono, fontSize: 30, fontWeight: 800, lineHeight: 1 }}>{plan.dest.icao}</div>
            <div style={{ color: 'var(--muted)', fontSize: 12, maxWidth: 220 }}>{plan.dest.name}{plan.dest.rwy ? ` · RWY ${plan.dest.rwy}` : ''}</div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '14px 0' }}>
          <Badge color="var(--accent)">{plan.sourceLabel}</Badge>
          {plan.airac && <Badge color="var(--green)">AIRAC {plan.airac}</Badge>}
          {plan.callsign && <Badge>{plan.callsign}</Badge>}
          {plan.alternate && <Badge>ALTN {plan.alternate}</Badge>}
          {plan.sid && <Badge color={KIND_COLOR.sid}>SID {plan.sid}</Badge>}
          {plan.star && <Badge color={KIND_COLOR.star}>STAR {plan.star}</Badge>}
          {plan.estimate && <Badge title="Still-air estimate from typical type performance">ESTIMATE</Badge>}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 14 }}>
          <Stat label="Distance" value={`${fmtNum(plan.distance_nm)} nm`} sub={plan.gc_nm ? `${fmtNum(plan.gc_nm)} nm direct` : null} />
          <Stat label="Block time" value={fmtMin(plan.block_min)} sub={`${fmtMin(plan.air_min)} airborne`} />
          <Stat label="Cruise" value={fmtAlt(plan.cruise_ft)} sub={plan.tas ? `${Math.round(plan.tas)} kt TAS` : null} />
          <Stat label="Takeoff fuel" value={`${fmtNum(plan.fuel.takeoff)} ${u}`} sub={`ramp ${fmtNum(plan.fuel.ramp)}`} />
          <Stat label="Aircraft" value={plan.aircraftType || '—'} sub={plan.aircraftLabel} />
        </div>
      </div>

      {/* Route string */}
      <Card title="Route" right={<span style={{ display: 'flex', gap: 6 }}>
        <CopyButton text={plan.route || ''} />
        {plan.simbriefUrl && <a href={plan.simbriefUrl} target="_blank" rel="noreferrer"><Button small>Open in SimBrief ↗</Button></a>}
        {plan.links.map(l => <a key={l.href} href={l.href} target="_blank" rel="noreferrer"><Button small>{l.label} ↗</Button></a>)}
      </span>}>
        <div style={{ ...mono, fontSize: 14, lineHeight: 1.7, wordBreak: 'break-word' }}>
          {(plan.route || 'DCT').split(/\s+/).map((tok, i) => {
            const isAwy = plan.legs.some(l => l.via === tok && l.kind === 'awy')
            const isProc = tok === plan.sid || tok === plan.star
            return (
              <span key={i} style={{ marginRight: 8, color: isProc ? (tok === plan.sid ? KIND_COLOR.sid : KIND_COLOR.star) : isAwy ? 'var(--accent)' : 'var(--text)' }}>{tok}</span>
            )
          })}
        </div>
        {plan.stepclimb && <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 6 }}>Step climbs: <span style={mono}>{plan.stepclimb}</span></div>}
        {plan.notes.map(n => <div key={n} style={{ color: '#d29922', fontSize: 12, marginTop: 6 }}>⚠ {n}</div>)}
      </Card>

      {/* Map + times/fuel */}
      <div className="plan-grid-2">
        <div style={{ ...card, overflow: 'hidden', height: 440, position: 'relative' }}>
          <RouteMap plan={plan} visible={visible} />
          <div className="plan-legend" style={{ bottom: 12, left: 12 }}>
            {kinds.map(k => (
              <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--muted)' }}>
                <span style={{ width: 16, borderTop: `3px ${k === 'dct' ? 'dashed' : 'solid'} ${KIND_COLOR[k]}` }} />{KIND_LABEL[k]}
              </div>
            ))}
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Card title="Time" right={<b>{fmtMin(plan.block_min)}</b>}>
            <StackBar rows={plan.timeline.map(t => ({ ...t, value: t.min }))} total={timeTotal || 1} fmt={fmtMin} />
          </Card>
          <Card title={`Fuel (${u})`} right={<b>{fmtNum(plan.fuel.ramp)} ramp</b>}>
            <StackBar rows={plan.fuel.rows} total={fuelTotal || 1} fmt={fmtNum} />
            <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid var(--border)', marginTop: 10, paddingTop: 8, fontSize: 12, color: 'var(--muted)' }}>
              <span>Takeoff <b style={{ color: 'var(--text)' }}>{fmtNum(plan.fuel.takeoff)}</b></span>
              <span>Landing <b style={{ color: 'var(--text)' }}>{fmtNum(plan.fuel.landing)}</b></span>
            </div>
          </Card>
          {plan.weights && (
            <Card title={`Weights (${plan.weights.units})`} right={plan.pax != null ? <span style={{ color: 'var(--muted)', fontSize: 12 }}>{plan.pax} pax</span> : null}>
              {plan.weights.rows.map(([l, v, max]) => {
                const pct = max ? Math.min(100, (v / max) * 100) : 0
                return (
                  <div key={l} style={{ marginBottom: 8 }}>
                    <div style={{ display: 'flex', fontSize: 12, marginBottom: 3 }}>
                      <span style={{ color: 'var(--muted)' }}>{l}</span>
                      <span style={{ marginLeft: 'auto' }}>{fmtNum(v)}{max ? <span style={{ color: 'var(--muted)' }}> / {fmtNum(max)}</span> : null}</span>
                    </div>
                    <div style={{ height: 6, background: '#21262d', borderRadius: 3 }}>
                      <div style={{ width: `${pct}%`, height: '100%', borderRadius: 3, background: pct > 97 ? '#d29922' : '#58a6ff' }} />
                    </div>
                  </div>
                )
              })}
            </Card>
          )}
        </div>
      </div>

      <Card title="Vertical profile"><ProfileChart plan={plan} /></Card>

      {plan.metar && (plan.metar.orig || plan.metar.dest) && (
        <Card title="METAR">
          {[plan.metar.orig, plan.metar.dest].filter(Boolean).map(m => (
            <div key={m} style={{ ...mono, fontSize: 12, marginBottom: 4 }}>{m}</div>
          ))}
        </Card>
      )}

      <Card title={`Navlog · ${plan.legs.length} fixes`}><Navlog plan={plan} /></Card>
    </div>
  )
}

// ── Tab ───────────────────────────────────────────────────────────────────

export default function FlightPlan({ aircraft, navdata, visible, request }) {
  const [mode, setMode] = useState('inhouse')
  const [orig, setOrig] = useState(null)
  const [dest, setDest] = useState(null)
  const [acType, setAcType] = useState('A320')
  const [fl, setFl] = useState('')
  const [sbUser, setSbUser] = useState(() => store.get(SB_KEY))
  const [plan, setPlan] = useState(null)
  const [inhouse, setInhouse] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  const build = (o = orig, d = dest, t = acType) => {
    if (!o || !d) return
    setLoading(true); setError(null)
    api.plan.route({ orig: o.icao, dest: d.icao, type: t, fl: fl || undefined })
      .then(r => { const p = fromInhouse(r); setPlan(p); setInhouse(p) })
      .catch(e => setError(e.message))
      .finally(() => setLoading(false))
  }

  const fetchSimbrief = () => {
    if (!sbUser.trim()) return
    store.set(SB_KEY, sbUser.trim())
    setLoading(true); setError(null)
    api.plan.simbrief(sbUser.trim())
      .then(r => setPlan(fromSimbrief(r)))
      .catch(e => setError(`SimBrief: ${e.message}`))
      .finally(() => setLoading(false))
  }

  // Hand-off from the Destinations tab.
  useEffect(() => {
    if (!request) return
    setOrig(request.orig); setDest(request.dest); setAcType(request.type); setMode('inhouse')
    build(request.orig, request.dest, request.type)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request])

  const US = ['US', 'PR', 'VI', 'GU', 'AS', 'MP', 'UM']
  const outsideCifp = orig && dest && !(US.includes(orig.iso_country) && US.includes(dest.iso_country))
  const sameAsInhouse = inhouse && orig && dest && inhouse.orig.icao === orig.icao && inhouse.dest.icao === dest.icao
  const dispatchUrl = orig && dest ? simbriefDispatchUrl({
    orig: orig.icao, dest: dest.icao, type: aircraft.find(a => a.icao === acType)?.type || acType,
    route: sameAsInhouse && inhouse.source === 'cifp' ? inhouse.route : null,
    cruiseFt: fl ? +fl * 100 : sameAsInhouse ? inhouse.cruise_ft : null,
  }) : 'https://dispatch.simbrief.com/options/custom'

  const seg = (m, title, sub) => (
    <button onClick={() => setMode(m)} style={{
      flex: 1, textAlign: 'left', padding: '10px 14px', cursor: 'pointer', borderRadius: 6,
      background: mode === m ? 'rgba(88,166,255,0.12)' : 'transparent',
      border: `1px solid ${mode === m ? 'var(--accent)' : 'var(--border)'}`, color: 'var(--text)',
    }}>
      <div style={{ fontWeight: 600, fontSize: 13 }}>{title}</div>
      <div style={{ color: 'var(--muted)', fontSize: 11 }}>{sub}</div>
    </button>
  )

  return (
    <div style={{ padding: 20, maxWidth: 1280, margin: '0 auto' }}>
      <div style={{ ...card, padding: 16, marginBottom: 16 }}>
        <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
          {seg('inhouse', 'Build here',
            navdata?.cycle ? `US airways & SIDs/STARs · FAA CIFP AIRAC ${navdata.cycle} · direct elsewhere` : 'FAA CIFP navdata not imported — direct routing only')}
          {seg('simbrief', 'SimBrief', 'Worldwide · current Navigraph AIRAC · winds, weights & OFP')}
        </div>

        <div className="plan-form">
          <div><div style={{ ...label, marginBottom: 6 }}>From</div><AirportPicker value={orig} onChange={setOrig} /></div>
          <div><div style={{ ...label, marginBottom: 6 }}>To</div><AirportPicker value={dest} onChange={setDest} /></div>
          <div>
            <div style={{ ...label, marginBottom: 6 }}>Aircraft</div>
            <select style={input} value={acType} onChange={e => setAcType(e.target.value)}>
              {aircraft.map(a => <option key={a.icao} value={a.icao}>{a.icao} · {a.name}</option>)}
            </select>
          </div>
          <div>
            <div style={{ ...label, marginBottom: 6 }}>Cruise FL</div>
            <input style={input} type="number" placeholder="auto" min={10} max={510} value={fl} onChange={e => setFl(e.target.value)} />
          </div>
          <div style={{ alignSelf: 'end' }}>
            {mode === 'inhouse'
              ? <Button primary disabled={!orig || !dest || loading} onClick={() => build()} style={{ width: '100%' }}>{loading ? 'Planning…' : 'Build plan'}</Button>
              : <a href={dispatchUrl} target="_blank" rel="noreferrer" style={{ pointerEvents: orig && dest ? 'auto' : 'none' }}>
                  <Button primary disabled={!orig || !dest} style={{ width: '100%' }}>Generate in SimBrief ↗</Button>
                </a>}
          </div>
        </div>

        {mode === 'inhouse' && outsideCifp && (
          <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 10 }}>
            ℹ FAA CIFP only covers US airspace, so this pair gets a direct plan with profile and fuel.
            For airways and procedures, switch to <a href="#" onClick={e => { e.preventDefault(); setMode('simbrief') }}>SimBrief</a>.
          </div>
        )}

        {mode === 'simbrief' && (
          <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'end', flexWrap: 'wrap' }}>
              <div style={{ flex: '1 1 220px', maxWidth: 320 }}>
                <div style={{ ...label, marginBottom: 6 }}>SimBrief username or pilot ID</div>
                <input style={input} value={sbUser} placeholder="e.g. 123456"
                  onChange={e => setSbUser(e.target.value)} onKeyDown={e => e.key === 'Enter' && fetchSimbrief()} />
              </div>
              <Button disabled={!sbUser.trim() || loading} onClick={fetchSimbrief}>{loading ? 'Fetching…' : 'Load latest OFP'}</Button>
            </div>
            <ol style={{ color: 'var(--muted)', fontSize: 12, margin: '10px 0 0 18px', lineHeight: 1.7 }}>
              <li>Pick airports and aircraft above, then <b>Generate in SimBrief</b>. It opens pre-filled{sameAsInhouse && inhouse.source === 'cifp' ? ', including the route built here' : ''}.</li>
              <li>Hit <i>Generate Flight</i> on SimBrief (free account).</li>
              <li>Come back and <b>Load latest OFP</b> to see it here.</li>
            </ol>
          </div>
        )}
        {error && <div style={{ color: 'var(--red)', fontSize: 13, marginTop: 10 }}>{error}</div>}
      </div>

      <RealFlights orig={orig} dest={dest} />

      {plan ? <PlanView plan={plan} visible={visible} /> : (
        <div className="plan-empty" style={{ position: 'static', padding: '60px 20px' }}>
          <div style={{ fontSize: 24, marginBottom: 6 }}>Build a flight plan</div>
          <div style={{ color: 'var(--muted)' }}>Choose departure and arrival, or pick a destination on the Destinations tab.</div>
        </div>
      )}
    </div>
  )
}

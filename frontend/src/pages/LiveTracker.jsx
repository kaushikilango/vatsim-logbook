import { useEffect, useMemo, useRef, useState } from 'react'
import { MapContainer, TileLayer, Polyline, CircleMarker, Popup, Tooltip, useMapEvents } from 'react-leaflet'
import { TILE_URL, TILE_ATTRIBUTION, TILE_SUBDOMAINS } from '../utils/basemap'
import { unwrapTrack, alignLng, PAN_BOUNDS } from '../utils/geo'
import { greatCircle, unwrapLatLngs, distNm } from '../utils/gc'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { useLive } from '../hooks/useLive'
import { api } from '../api'
import Runways from '../components/Runways'
import MapLimits from '../components/MapLimits'
import WeatherBlock from '../components/WeatherBlock'
import AtisBlock from '../components/AtisBlock'
import { FitBounds } from '../components/plan/ui'

const MAX_LIVE_TRAIL = 5000   // cap only for live-appended points; historical always shown in full

// ── Altitude colour bands ─────────────────────────────────────────────────────
function altColor(alt) {
  if (alt == null) return '#58a6ff'
  if (alt > 35000) return '#a78bfa'   // violet  — cruise
  if (alt > 20000) return '#58a6ff'   // blue    — high
  if (alt > 5000)  return '#34d399'   // green   — climbing/descending
  return '#fbbf24'                     // yellow  — low / approach
}

// Catmull-Rom spline — smooth curves between track points
function catmullRomInterp(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t
  const cr = (a, b, c, d) =>
    0.5 * ((2*b) + (-a + c)*t + (2*a - 5*b + 4*c - d)*t2 + (-a + 3*b - 3*c + d)*t3)
  return { lat: cr(p0.lat, p1.lat, p2.lat, p3.lat), lng: cr(p0.lng, p1.lng, p2.lng, p3.lng), alt: p1.alt + (p2.alt - p1.alt) * t }
}

const SMOOTH_STEPS = 6

function smoothTrail(trail) {
  if (trail.length < 2) return trail
  const n = trail.length, out = []
  for (let i = 0; i < n - 1; i++) {
    const p0 = trail[Math.max(0, i - 1)], p1 = trail[i]
    const p2 = trail[i + 1], p3 = trail[Math.min(n - 1, i + 2)]
    out.push(p1)
    for (let j = 1; j < SMOOTH_STEPS; j++)
      out.push(catmullRomInterp(p0, p1, p2, p3, j / SMOOTH_STEPS))
  }
  out.push(trail[n - 1])
  return out
}

// Fading, altitude-coloured segments from trail array [{lat,lng,alt}].
// Longitudes arrive unwrapped, so a dateline crossing stays one continuous
// line running into the next copy of the world.
function buildSegments(trail) {
  if (trail.length < 2) return []
  const total = trail.length
  return trail.slice(1).map((pt, i) => {
    const recency = (i + 1) / total
    return {
      positions: [[trail[i].lat, trail[i].lng], [pt.lat, pt.lng]],
      color:   altColor(pt.alt),
      opacity: 0.2 + recency * 0.8,
      weight:  1.5 + recency * 2.5,
    }
  })
}

// Course between two track points — used when a stored point has no heading
function bearing(a, b) {
  const rad = d => d * Math.PI / 180
  const lat1 = rad(a.lat), lat2 = rad(b.lat), dLng = rad(b.lng - a.lng)
  const y = Math.sin(dLng) * Math.cos(lat2)
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng)
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360
}

// ── Planned route ─────────────────────────────────────────────────────────────
// Waypoints from /flights/:id/planned, unwrapped and shifted into the same
// world copy as the track (refLng), plus a great-circle-densified line.
function layoutPlanned(points, refLng) {
  if (!points?.length) return null
  const raw = unwrapLatLngs(points.map(p => [p.lat, p.lon]))
  const shift = refLng == null ? 0 : alignLng(raw[0][1], refLng) - raw[0][1]
  const wpts = points.map((p, i) => ({ ...p, lat: raw[i][0], lng: raw[i][1] + shift }))
  const cum = [0]
  for (let i = 1; i < wpts.length; i++)
    cum.push(cum[i - 1] + distNm([wpts[i - 1].lat, wpts[i - 1].lng], [wpts[i].lat, wpts[i].lng]))
  return { wpts, cum, total: cum[cum.length - 1] }
}

// Great-circle polyline through [lat, lng] points, kept in their world copy.
function densify(latlngs) {
  if (latlngs.length < 2) return latlngs
  const out = []
  for (let i = 0; i < latlngs.length - 1; i++) {
    const a = latlngs[i], b = latlngs[i + 1]
    const n = Math.max(1, Math.ceil(distNm(a, b) / 60))
    const seg = unwrapLatLngs(greatCircle(a, b, n))
    const shift = a[1] - seg[0][1]
    for (let j = i ? 1 : 0; j < seg.length; j++) out.push([seg[j][0], seg[j][1] + shift])
  }
  return out
}

// Where the aircraft is along the plan: the leg it's closest to (flat
// approximation, fine at leg scale) and the distance left via the remaining
// waypoints.
function routeProgress(plan, pos) {
  if (!plan || !pos || plan.wpts.length < 2) return null
  const { wpts, cum, total } = plan
  const k = Math.cos(pos.lat * Math.PI / 180)
  let best = null
  for (let i = 0; i < wpts.length - 1; i++) {
    const a = wpts[i], b = wpts[i + 1]
    const ax = a.lng * k, ay = a.lat, bx = b.lng * k, by = b.lat, px = pos.lng * k, py = pos.lat
    const dx = bx - ax, dy = by - ay
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)))
    const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
    if (!best || d < best.d) best = { d, i, t }
  }
  const next = wpts[best.i + 1]
  const toNext = distNm([pos.lat, pos.lng], [next.lat, next.lng])
  const remaining = toNext + (total - cum[best.i + 1])
  return { nextIdx: best.i + 1, next, toNext, remaining, offTrack: best.d * 60 }
}

// VATSIM altitude is free text: "35000", "FL350", "F350", "A050".
function fmtFiledAlt(a) {
  if (!a) return '—'
  const s = String(a).toUpperCase().trim()
  if (/^\d+$/.test(s)) { const n = +s; return n >= 18000 ? `FL${String(Math.round(n / 100)).padStart(3, '0')}` : `${n.toLocaleString()} ft` }
  return s.replace(/^F(?=\d)/, 'FL')
}

// "0127" → 87 minutes
const hhmmToMin = (s) => (/^\d{3,4}$/.test(s || '') ? Math.floor(+s / 100) * 60 + (+s % 100) : null)

const fmtHm = (min) => {
  if (min == null || !isFinite(min)) return '—'
  const h = Math.floor(min / 60), m = Math.round(min % 60)
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`
}

// ── Aircraft icon ─────────────────────────────────────────────────────────────
// `stale` = last known point of a finished/offline track: smaller and muted so
// it doesn't read as a live aircraft
function aircraftIcon(heading, stale = false) {
  const size = stale ? 26 : 38
  return L.divIcon({
    className: '',
    html: `<div style="transform:rotate(${heading}deg);width:44px;height:44px;display:flex;align-items:center;justify-content:center">
      <svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="${stale ? '#8b949e' : '#58a6ff'}"
           style="filter:drop-shadow(0 1px 3px rgba(0,0,0,0.8))">
        <path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>
      </svg>
    </div>`,
    iconAnchor: [22, 22],
  })
}

// ── Aircraft marker — moves the Leaflet marker imperatively ──────────────────
function AircraftMarker({ position, autoPan }) {
  const map     = useMapEvents({})
  const markerRef = useRef(null)

  useEffect(() => {
    if (!position) return
    const latlng = [position.lat, position.lng]
    if (!markerRef.current) {
      markerRef.current = L.marker(latlng, { icon: aircraftIcon(position.heading, position.stale) }).addTo(map)
    } else {
      markerRef.current.setLatLng(latlng)
      markerRef.current.setIcon(aircraftIcon(position.heading, position.stale))
    }
    if (autoPan) map.panTo(latlng, { animate: true, duration: 1 })
  }, [position, autoPan, map])

  useEffect(() => () => { markerRef.current?.remove() }, [])
  return null
}

// ── Interaction tracker — tells us when the user manually moves the map ───────
function InteractionTracker({ onDrag, onIdle }) {
  useMapEvents({ dragstart: onDrag, zoomstart: onDrag, moveend: onIdle })
  return null
}

// ── Legend row ────────────────────────────────────────────────────────────────
const ALT_LEGEND = [
  { color: '#a78bfa', label: 'FL350+' },
  { color: '#58a6ff', label: 'FL200–350' },
  { color: '#34d399', label: 'FL050–200' },
  { color: '#fbbf24', label: 'Below FL050' },
]

// ── Departure / arrival ATIS + weather ───────────────────────────────────────
function AirportInfo({ icao, role, color, defaultOpen = true }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8, marginTop: 8 }}>
      <button onClick={() => setOpen(o => !o)} style={{
        display: 'flex', alignItems: 'center', gap: 6, width: '100%', background: 'none', border: 'none',
        padding: 0, cursor: 'pointer', color: 'var(--muted)', fontSize: 10, fontWeight: 600,
        textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: open ? 8 : 0,
      }}>
        <span style={{ color }}>{icao}</span><span>{role}</span>
        <span style={{ marginLeft: 'auto' }}>{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <AtisBlock icao={icao} />
          <WeatherBlock icao={icao} />
        </div>
      )}
    </div>
  )
}

// ── Main component ────────────────────────────────────────────────────────────
export default function LiveTracker() {
  const { position, online, prefile } = useLive()

  const [trail,    setTrail]    = useState([])   // [{lat, lng, alt}]
  const [dep,      setDep]      = useState(null) // {icao, name, latitude, longitude}
  const [arr,      setArr]      = useState(null)
  const [planned,  setPlanned]  = useState(null) // {source, points, unresolved, …}
  const [autoPan,  setAutoPan]  = useState(true)
  const [pre,      setPre]      = useState(null) // prefile view: {planned, dep, arr}
  const [loaded,   setLoaded]   = useState(false)
  const idleTimer = useRef(null)

  // Which flight to show: from /status on load, then from live positions — so
  // connecting after the page opened (e.g. from the prefile view) loads the
  // new flight's track, airports and planned route too.
  const [flightId, setFlightId] = useState(null)
  useEffect(() => {
    api.status().then(s => { if (s.flight_id) setFlightId(s.flight_id); else setLoaded(true) })
      .catch(() => setLoaded(true))
  }, [])
  useEffect(() => {
    if (position?.flight_id && position.flight_id !== flightId) setFlightId(position.flight_id)
  }, [position, flightId])

  // Load track history + dep/arr airports + planned route for that flight
  useEffect(() => {
    if (!flightId) return
    let live = true
    setLoaded(false)
    setTrail([]); setPlanned(null); setDep(null); setArr(null)
    ;(async () => {
      try {
        const pts = await api.track(flightId)
        if (live) setTrail(pts.map(p => ({
          lat: p.latitude, lng: p.longitude, alt: p.altitude, hdg: p.heading,
        })))
      } catch { /* no positions yet */ }

      // Expected path from the filed flight plan
      api.planned(flightId).then(p => live && setPlanned(p)).catch(() => {})

      // Departure / arrival airports
      try {
        const flight = await api.flight(flightId)
        if (flight.departure) api.airport(flight.departure).then(a => live && setDep(a)).catch(() => {})
        if (flight.arrival) api.airport(flight.arrival).then(a => live && setArr(a)).catch(() => {})
      } catch { /* flight row missing */ }

      if (live) setLoaded(true)
    })()
    return () => { live = false }
  }, [flightId])

  // Prefiled but not connected: show the prefile and its planned route instead
  // of the (empty or stale) live view. Refetch whenever the prefile changes.
  const preMode = !online && !!prefile
  const preKey  = prefile ? `${prefile.departure}|${prefile.arrival}|${prefile.route}|${prefile.last_updated}` : null
  useEffect(() => {
    if (!preMode) { setPre(null); return }
    let live = true
    const p = prefile
    Promise.all([
      api.prefilePlanned().catch(() => null),
      p.departure ? api.airport(p.departure).catch(() => null) : null,
      p.arrival ? api.airport(p.arrival).catch(() => null) : null,
    ]).then(([planned, d, a]) => live && setPre({ planned, dep: d, arr: a }))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preMode, preKey])

  // Append live WS positions to trail
  useEffect(() => {
    if (!position || !loaded) return
    setTrail(prev => [
      ...prev.slice(-(MAX_LIVE_TRAIL - 1)),
      { lat: position.lat, lng: position.lng, alt: position.altitude, hdg: position.heading },
    ])
  }, [position, loaded])

  // Smart auto-pan handlers
  const onDrag = () => {
    setAutoPan(false)
    clearTimeout(idleTimer.current)
  }
  const onIdle = () => {
    clearTimeout(idleTimer.current)
    idleTimer.current = setTimeout(() => setAutoPan(true), 5000)
  }

  // Unwrapped so a dateline crossing stays continuous instead of snapping
  // back across the map (and so the spline doesn't smear across the seam)
  const unwrapped = useMemo(() => unwrapTrack(preMode ? [] : trail), [trail, preMode])
  const smoothed  = useMemo(() => smoothTrail(unwrapped), [unwrapped])
  const segments  = useMemo(() => buildSegments(smoothed), [smoothed])

  // Everything else on the map has to land in the same copy as the track
  const startLng = unwrapped.length ? unwrapped[0].lng : position?.lng
  const endLng   = unwrapped.length ? unwrapped[unwrapped.length - 1].lng : position?.lng

  // No live position (offline, or the first WS frame hasn't landed yet) — park
  // the plane on the last known point so the track never ends in nothing
  const planePos = useMemo(() => {
    if (position) return { ...position, lng: alignLng(position.lng, endLng ?? position.lng) }
    if (!unwrapped.length) return null
    const last = unwrapped[unwrapped.length - 1]
    const prev = unwrapped[unwrapped.length - 2]
    return {
      lat: last.lat, lng: last.lng, stale: true,
      heading: last.hdg ?? (prev ? bearing(prev, last) : 0),
    }
  }, [position, unwrapped, endLng])

  // In prefile mode the airports and route come from the prefile instead.
  const depA     = preMode ? pre?.dep : dep
  const arrA     = preMode ? pre?.arr : arr
  const routeSrc = preMode ? pre?.planned : planned

  // Planned route: whole line faint, the part still ahead of the aircraft
  // brighter, starting from the aircraft itself.
  const plan     = useMemo(() => layoutPlanned(routeSrc?.points, startLng), [routeSrc, startLng])
  const planEnd  = plan?.wpts[plan.wpts.length - 1].lng

  const depLng = depA && alignLng(depA.longitude, plan?.wpts[0].lng ?? startLng ?? depA.longitude)
  const arrLng = arrA && alignLng(arrA.longitude, planEnd ?? endLng ?? arrA.longitude)

  const planLine = useMemo(() => plan ? densify(plan.wpts.map(w => [w.lat, w.lng])) : [], [plan])
  const progress = useMemo(() => {
    if (!plan || !planePos) return null
    // Bring the aircraft into the route's world copy before measuring.
    const near = plan.wpts.reduce((a, w) => Math.abs(w.lng - planePos.lng) < Math.abs(a - planePos.lng) ? w.lng : a, plan.wpts[0].lng)
    return routeProgress(plan, { lat: planePos.lat, lng: alignLng(planePos.lng, near) })
  }, [plan, planePos])
  const aheadLine = useMemo(() => {
    if (!plan || !progress || !planePos) return []
    const start = [planePos.lat, alignLng(planePos.lng, progress.next.lng)]
    return densify([start, ...plan.wpts.slice(progress.nextIdx).map(w => [w.lat, w.lng])])
  }, [plan, progress, planePos])
  const eteMin = progress && position?.groundspeed > 50 ? progress.remaining / position.groundspeed * 60 : null

  const center   = planePos ? [planePos.lat, planePos.lng] : [20, 0]
  const zoom     = position ? 7 : 2

  const routeNote = routeSrc && (
    <div style={{ color: 'var(--muted)', fontSize: 10, marginBottom: 10, maxWidth: 210, lineHeight: 1.5 }}>
      {routeSrc.source === 'simbrief'
        ? `Planned route: SimBrief OFP${routeSrc.airac ? ` · AIRAC ${routeSrc.airac}` : ''}`
        : `Planned route: filed plan · ${routeSrc.resolved} fix${routeSrc.resolved === 1 ? '' : 'es'} placed`}
      {routeSrc.unresolved?.length > 0 && (
        <span title={routeSrc.unresolved.join(' ')}> · {routeSrc.unresolved.length} not found (straight line)</span>
      )}
    </div>
  )

  // Departure and arrival ATIS + METAR. Once airborne the departure section
  // starts collapsed (keyed on that, so it re-collapses after takeoff).
  const airborne = (position?.groundspeed ?? 0) > 50
  const airportInfo = (
    <>
      {depA && <AirportInfo key={`dep-${depA.icao}-${airborne}`} icao={depA.icao} role="Departure" color="#3fb950" defaultOpen={!airborne} />}
      {arrA && <AirportInfo key={`arr-${arrA.icao}`} icao={arrA.icao} role="Arrival" color="#f0883e" />}
    </>
  )

  const fmtAlt = alt => alt != null
    ? (alt >= 1000 ? `FL${Math.round(alt / 100).toString().padStart(3, '0')}` : `${alt.toLocaleString()} ft`)
    : '—'

  return (
    <div style={{ position: 'relative', height: 'calc(100vh - 52px)' }}>
      <MapContainer center={center} zoom={zoom} style={{ height: '100%', width: '100%' }}
        maxBounds={PAN_BOUNDS} maxBoundsViscosity={1}>
        <MapLimits />
        <TileLayer url={TILE_URL} attribution={TILE_ATTRIBUTION} subdomains={TILE_SUBDOMAINS} />

        <InteractionTracker onDrag={onDrag} onIdle={onIdle} />
        {preMode && plan && (
          <FitBounds points={plan.wpts.map(w => [w.lat, w.lng])} fitKey={preKey} padding={60} />
        )}

        {/* Planned route (under the flown trail) */}
        {planLine.length > 1 && (
          <Polyline positions={planLine} color="#e6edf3" weight={1.5} opacity={0.28} dashArray="4 6" interactive={false} />
        )}
        {aheadLine.length > 1 && (
          <Polyline positions={aheadLine} color="#e6edf3" weight={2} opacity={0.75} dashArray="6 6" interactive={false} />
        )}
        {plan?.wpts.slice(1, -1).map((w, i) => {
          const isNext = progress && w === progress.next
          const passed = progress && i + 1 < progress.nextIdx
          return (
            <CircleMarker key={`${w.ident}-${i}`} center={[w.lat, w.lng]}
              radius={isNext ? 4 : 2.5} weight={1}
              color={isNext ? '#fbbf24' : '#e6edf3'} fillColor={isNext ? '#fbbf24' : '#0d1117'}
              fillOpacity={1} opacity={passed ? 0.35 : 0.9}>
              <Tooltip direction="top" offset={[0, -4]} permanent={!!isNext} className="fix-label">
                {w.ident}{w.via && w.via !== 'DCT' ? <span style={{ opacity: 0.6 }}> · {w.via}</span> : null}
              </Tooltip>
            </CircleMarker>
          )
        })}

        {/* Altitude-coloured fading trail */}
        {segments.map((seg, i) => (
          <Polyline key={i} positions={seg.positions}
            color={seg.color} weight={seg.weight} opacity={seg.opacity} />
        ))}

        {/* Runway rectangles */}
        {depA && <Runways icao={depA.icao} refLng={depLng} />}
        {arrA && <Runways icao={arrA.icao} refLng={arrLng} />}

        {/* Departure airport */}
        {depA && (
          <CircleMarker center={[depA.latitude, depLng]}
            radius={2} color="#3fb950" fillColor="#3fb950" fillOpacity={0.5} weight={1}>
            <Popup>
              <strong>{depA.icao}</strong><br />{depA.name}
            </Popup>
          </CircleMarker>
        )}

        {/* Destination airport */}
        {arrA && (
          <CircleMarker center={[arrA.latitude, arrLng]}
            radius={2} color="#f0883e" fillColor="#f0883e" fillOpacity={0.5} weight={1}>
            <Popup>
              <strong>{arrA.icao}</strong><br />{arrA.name}
            </Popup>
          </CircleMarker>
        )}

        {/* Aircraft */}
        {planePos && <AircraftMarker position={planePos} autoPan={autoPan} />}
      </MapContainer>

      {/* HUD */}
      <div style={{
        position: 'absolute', top: 16, right: 16,
        background: 'rgba(22,27,34,0.92)', border: '1px solid var(--border)',
        borderRadius: 8, padding: '12px 16px', minWidth: 190, width: 290, zIndex: 1000,
        maxHeight: 'calc(100% - 32px)', overflowY: 'auto', boxSizing: 'border-box',
      }}>
        {/* Status dot */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
          <span style={{
            width: 8, height: 8, borderRadius: '50%',
            background: online ? 'var(--green)' : preMode ? '#fbbf24' : 'var(--border)',
            boxShadow: online ? '0 0 6px var(--green)' : preMode ? '0 0 6px #fbbf24' : 'none',
          }} />
          <span style={{ fontWeight: 600 }}>{online ? 'ONLINE' : preMode ? 'PREFILED' : 'OFFLINE'}</span>
        </div>

        {position ? (
          <>
            {/* Route line */}
            {(dep || arr) && (
              <div style={{ color: 'var(--muted)', fontSize: 11, marginBottom: 8 }}>
                <span style={{ color: '#3fb950' }}>{dep?.icao ?? '?'}</span>
                <span style={{ margin: '0 4px' }}>→</span>
                <span style={{ color: '#f0883e' }}>{arr?.icao ?? '?'}</span>
              </div>
            )}
            <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 10 }}>
              {[
                ['Callsign', position.callsign],
                ...(progress ? [
                  ['Next',     `${progress.next.ident} · ${Math.round(progress.toNext)} nm`],
                  ['To go',    `${Math.round(progress.remaining).toLocaleString()} nm`],
                  ['ETE',      fmtHm(eteMin)],
                ] : []),
                ['Altitude', fmtAlt(position.altitude)],
                ['G/Speed',  `${position.groundspeed} kt`],
                ['Heading',  `${position.heading}°`],
                ['Squawk',   position.transponder ?? '—'],
                ['Lat',      position.lat?.toFixed(4)],
                ['Lng',      position.lng?.toFixed(4)],
              ].map(([k, v]) => (
                <tr key={k}>
                  <td style={{ color: 'var(--muted)', paddingRight: 12, paddingBottom: 4, fontSize: 12 }}>{k}</td>
                  <td style={{ fontWeight: 500, fontSize: 12 }}>{v}</td>
                </tr>
              ))}
            </table>
            {routeNote}
            {airportInfo}
          </>
        ) : preMode ? (
          <>
            <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 2 }}>{prefile.callsign}</div>
            <div style={{ color: 'var(--muted)', fontSize: 11, marginBottom: 8 }}>
              <span style={{ color: '#3fb950' }}>{prefile.departure || '?'}</span>
              <span style={{ margin: '0 4px' }}>→</span>
              <span style={{ color: '#f0883e' }}>{prefile.arrival || '?'}</span>
              {prefile.alternate && <span> · altn {prefile.alternate}</span>}
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 8 }}>
              <tbody>
                {[
                  ['Aircraft', prefile.aircraft_short || '—'],
                  ['Cruise',   `${fmtFiledAlt(prefile.altitude)}${prefile.cruise_tas ? ` · ${prefile.cruise_tas} kt` : ''}`],
                  ['Off block', prefile.deptime ? `${prefile.deptime.padStart(4, '0')}Z` : '—'],
                  ['EET',      fmtHm(hhmmToMin(prefile.enroute_time))],
                  ['Distance', plan ? `${Math.round(plan.total).toLocaleString()} nm` : '—'],
                ].map(([k, v]) => (
                  <tr key={k}>
                    <td style={{ color: 'var(--muted)', paddingRight: 12, paddingBottom: 4, fontSize: 12 }}>{k}</td>
                    <td style={{ fontWeight: 500, fontSize: 12 }}>{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {prefile.route && (
              <div style={{
                fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10, lineHeight: 1.5,
                maxWidth: 230, maxHeight: 90, overflowY: 'auto', wordBreak: 'break-word',
                background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 4,
                padding: '4px 6px', marginBottom: 6,
              }}>{prefile.route}</div>
            )}
            {routeNote}
            {airportInfo}
          </>
        ) : (
          <p style={{ color: 'var(--muted)', fontSize: 12 }}>
            {online ? 'Waiting for position…' : 'Not connected to VATSIM'}
          </p>
        )}
      </div>

      {/* Altitude legend */}
      <div style={{
        position: 'absolute', bottom: 16, right: 16, zIndex: 1000,
        background: 'rgba(22,27,34,0.88)', border: '1px solid var(--border)',
        borderRadius: 8, padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 6,
      }}>
        {plan && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
            <span style={{ width: 24, borderTop: '2px dashed #e6edf3', opacity: 0.75, display: 'inline-block' }} />
            <span style={{ color: 'var(--muted)' }}>Planned route</span>
          </div>
        )}
        {ALT_LEGEND.map(({ color, label }) => (
          <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
            <span style={{
              width: 24, height: 3, borderRadius: 2,
              background: color, display: 'inline-block',
              boxShadow: `0 0 4px ${color}88`,
            }} />
            <span style={{ color: 'var(--muted)' }}>{label}</span>
          </div>
        ))}
      </div>

      {/* Resume tracking button */}
      {!autoPan && position && (
        <button
          onClick={() => setAutoPan(true)}
          style={{
            position: 'absolute', bottom: 16, left: '50%', transform: 'translateX(-50%)',
            zIndex: 1000, padding: '8px 18px', borderRadius: 20,
            background: 'rgba(22,27,34,0.92)', border: '1px solid var(--border)',
            color: 'var(--accent)', cursor: 'pointer', fontSize: 13, fontWeight: 500,
          }}
        >
          ⊕ Resume tracking
        </button>
      )}
    </div>
  )
}

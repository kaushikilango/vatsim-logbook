// Real-world airline callsigns that fly the selected airport pair. Aircraft
// agnostic. Callsigns OpenSky saw flying the pair in the last few days come
// first (with departure time / type); the rest are from VRS standing-data.
import { useEffect, useState } from 'react'
import { api } from '../../api'
import { Card, Chip, Badge, mono } from './ui'

const AIRLINES_SHOWN = 8

// Copy that also works on plain http (LAN), where navigator.clipboard is absent.
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text)
  const ta = Object.assign(document.createElement('textarea'), { value: text })
  ta.style.cssText = 'position:fixed;opacity:0'
  document.body.appendChild(ta); ta.select()
  try { document.execCommand('copy') } finally { ta.remove() }
  return Promise.resolve()
}

const flightAwareUrl = (callsign) => `https://www.flightaware.com/live/flight/${encodeURIComponent(callsign)}`

const fmtDate = (iso) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })

function FlightChip({ f, days }) {
  const [copied, setCopied] = useState(false)
  const r = f.recent
  const title = [
    f.flight_no && `Flight ${f.flight_no}`,
    r && `Flown ${r.count}× in the last ${days} days, last ${fmtDate(r.last_seen)}`,
    r && `Usually departs ${r.dep_utc}Z`,
    r?.types.length && `Seen as ${r.types.join(', ')}`,
    r?.regs.length && `Regs ${r.regs.join(', ')}`,
    !f.nonstop && `Routing ${f.routing}`,
    f.kind !== 'scheduled' && f.kind,
    'Click: copy callsign and open on FlightAware',
  ].filter(Boolean).join('\n')
  return (
    // A real link so middle-click / open-in-new-tab work; the click handler
    // copies first, then the browser follows the link in a new tab.
    <a href={flightAwareUrl(f.callsign)} target="_blank" rel="noreferrer" title={title}
      onClick={() => copyText(f.callsign).then(() => {
        setCopied(true); setTimeout(() => setCopied(false), 1500)
      }).catch(() => {})}
      style={{
      display: 'inline-block', textDecoration: 'none',
      ...mono, fontSize: 12, padding: '3px 8px', borderRadius: 5, cursor: 'pointer',
      background: copied ? 'rgba(63,185,80,0.15)' : 'var(--bg)',
      border: `1px ${f.nonstop || r ? 'solid' : 'dashed'} ${copied ? 'var(--green)' : r ? 'rgba(63,185,80,0.55)' : 'var(--border)'}`,
      color: f.kind !== 'scheduled' ? 'var(--muted)' : 'var(--text)',
    }}>
      {copied ? 'Copied ✓ · opened FlightAware ↗' : <>
        {r && <span style={{ color: 'var(--green)', marginRight: 5 }}>●</span>}
        {f.callsign}
        {f.flight_no && <span style={{ color: 'var(--muted)', marginLeft: 6 }}>{f.flight_no}</span>}
        {r?.types.length > 0 && <span style={{ color: 'var(--accent)', marginLeft: 6 }}>
          ({r.types.slice(0, 2).join('/')}{r.types.length > 2 ? '…' : ''})
        </span>}
        {r && <span style={{ color: 'var(--muted)', marginLeft: 6 }}>{r.dep_utc}Z</span>}
      </>}
    </a>
  )
}

export default function RealFlights({ orig, dest }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [showOther, setShowOther] = useState(false)
  const [showAll, setShowAll] = useState(false)

  useEffect(() => {
    if (!orig || !dest) { setData(null); return }
    let live = true
    setLoading(true); setError(null); setShowAll(false)
    api.plan.flights({ orig: orig.icao, dest: dest.icao, include_other: showOther })
      .then(r => live && setData(r))
      .catch(e => live && setError(e.message))
      .finally(() => live && setLoading(false))
    return () => { live = false }
  }, [orig, dest, showOther])

  if (!orig || !dest) return null

  const airlines = data?.airlines ?? []
  const osky = data?.opensky
  const days = osky?.days ?? 4
  const oskyNote = {
    capped: 'Live OpenSky lookups are paused for today (daily limit reached)',
    error: 'OpenSky is unavailable right now',
  }[osky?.status]
  const shown = showAll ? airlines : airlines.slice(0, AIRLINES_SHOWN)
  const right = (
    <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      {data?.available && <span style={{ color: 'var(--muted)', fontSize: 12 }}>
        {data.recent > 0 && <><span style={{ color: 'var(--green)' }}>{data.recent} flown recently</span> · </>}
        {data.total} callsign{data.total === 1 ? '' : 's'} · {airlines.length} airline{airlines.length === 1 ? '' : 's'}
      </span>}
      {(data?.hidden > 0 || showOther) && (
        <Chip active={showOther} onClick={() => setShowOther(s => !s)}
          title="Positioning and charter flight numbers">
          Charter / positioning{!showOther && data?.hidden ? ` (${data.hidden})` : ''}
        </Chip>
      )}
    </span>
  )

  return (
    <Card title={`Real-world flights · ${orig.icao} → ${dest.icao}`} right={right} style={{ marginBottom: 16 }}>
      {loading && !data && <div style={{ color: 'var(--muted)', fontSize: 13 }}>Looking up callsigns…</div>}
      {error && <div style={{ color: 'var(--red)', fontSize: 13 }}>{error}</div>}
      {data && !data.available && (
        <div style={{ color: 'var(--muted)', fontSize: 13 }}>
          No airline route data imported yet. Run <span style={mono}>python import_routes.py</span> on the server.
        </div>
      )}
      {data?.available && airlines.length === 0 && (
        <div style={{ color: 'var(--muted)', fontSize: 13 }}>
          No airline callsigns on record for this pair. Try swapping direction or a nearby airport.
        </div>
      )}
      {shown.map(g => (
        <div key={g.code} style={{ display: 'flex', gap: 12, padding: '8px 0', borderTop: '1px solid #21262d', alignItems: 'baseline' }}>
          <div style={{ width: 190, flexShrink: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{g.name}</div>
            <div style={{ display: 'flex', gap: 4, marginTop: 2 }}>
              {g.icao && <Badge title="ICAO airline code (callsign prefix)">{g.icao}</Badge>}
              {g.iata && <Badge title="IATA airline code">{g.iata}</Badge>}
            </div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {g.flights.map(f => <FlightChip key={f.callsign} f={f} days={days} />)}
          </div>
        </div>
      ))}
      {airlines.length > AIRLINES_SHOWN && (
        <button onClick={() => setShowAll(s => !s)} style={{
          background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', fontSize: 12, padding: '8px 0 0',
        }}>{showAll ? 'Show fewer' : `Show all ${airlines.length} airlines`}</button>
      )}
      {data?.available && (
        <div style={{ color: 'var(--muted)', fontSize: 11, marginTop: 8, lineHeight: 1.6 }}>
          {oskyNote && <div style={{ color: '#d29922' }}>⚠ {oskyNote}{osky.fetched_at ? `; showing data from ${fmtDate(osky.fetched_at)}` : ''}.</div>}
          {airlines.length > 0 && <div>
            <span style={{ color: 'var(--green)' }}>●</span> flown in the last {days} days (time = usual departure, UTC; hover for details).
            {' '}Dashed = multi-stop flight that includes this leg. Others are historical and may be retired.
          </div>}
          <div>
            Recent flights: <a href="https://opensky-network.org" target="_blank" rel="noreferrer">OpenSky Network</a> (arrival airport estimated from ADS-B coverage).
            {' '}Historical: <a href="https://github.com/vradarserver/standing-data" target="_blank" rel="noreferrer">VRS standing-data</a>.
          </div>
        </div>
      )}
    </Card>
  )
}

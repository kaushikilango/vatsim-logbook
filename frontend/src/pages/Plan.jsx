import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api } from '../api'
import Destinations from '../components/plan/Destinations'
import FlightPlan from '../components/plan/FlightPlan'

const TABS = [
  ['destinations', 'Destinations', 'Where can I fly in N hours?'],
  ['route', 'Flight Plan', 'Route, profile & fuel'],
]

export default function Plan() {
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') === 'route' ? 'route' : 'destinations'
  const setTab = (t) => setParams(t === 'destinations' ? {} : { tab: t }, { replace: true })

  const [aircraft, setAircraft] = useState([])
  const [navdata, setNavdata] = useState(null)
  const [origin, setOrigin] = useState(null)
  const [request, setRequest] = useState(null)

  useEffect(() => {
    api.plan.aircraft().then(setAircraft).catch(() => {})
    api.plan.navdata().then(setNavdata).catch(() => {})
  }, [])

  const planFlight = (orig, dest, type) => {
    setRequest({ orig, dest, type, at: Date.now() })
    setTab('route')
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - 52px)' }}>
      <div className="plan-tabs">
        {TABS.map(([id, title, sub]) => (
          <button key={id} onClick={() => setTab(id)} className={tab === id ? 'active' : ''}>
            <span>{title}</span><small>{sub}</small>
          </button>
        ))}
        {navdata?.cycle && (
          <span className="plan-navdata" style={{ marginLeft: 'auto', color: 'var(--muted)', fontSize: 11, alignSelf: 'center', whiteSpace: 'nowrap' }}>
            Navdata: {navdata.source} AIRAC {navdata.cycle}
          </span>
        )}
      </div>
      {aircraft.length > 0 && (
        <>
          {/* Both tabs stay mounted so switching keeps their state. */}
          <div style={{ flex: 1, minHeight: 0, display: tab === 'destinations' ? 'block' : 'none' }}>
            <Destinations aircraft={aircraft} visible={tab === 'destinations'}
              origin={origin} setOrigin={setOrigin} onPlan={planFlight} />
          </div>
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: tab === 'route' ? 'block' : 'none' }}>
            <FlightPlan aircraft={aircraft} navdata={navdata} visible={tab === 'route'} request={request} />
          </div>
        </>
      )}
    </div>
  )
}

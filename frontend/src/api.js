const BASE = import.meta.env.VITE_API_URL ?? ''

async function get(url) {
  const r = await fetch(BASE + url)
  if (!r.ok) {
    // FastAPI puts a human-readable reason in `detail` — surface it.
    const body = await r.json().catch(() => null)
    throw new Error(body?.detail ? String(body.detail) : `${r.status} ${r.statusText}`)
  }
  return r.json()
}

const qs = (params) => new URLSearchParams(
  Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')
).toString()

export const api = {
  flights: (limit = 100, offset = 0, filters = {}) => {
    const p = new URLSearchParams({ limit, offset })
    if (filters.search)    p.set('search',    filters.search)
    if (filters.departure) p.set('departure', filters.departure)
    if (filters.arrival)   p.set('arrival',   filters.arrival)
    if (filters.aircraft)  p.set('aircraft',  filters.aircraft)
    return get(`/api/flights?${p}`)
  },

  flight: (id) =>
    get(`/api/flights/${id}`),

  track: (id) =>
    get(`/api/flights/${id}/track`),

  planned: (id) =>
    get(`/api/flights/${id}/planned`),

  prefilePlanned: () =>
    get('/api/prefile/planned'),

  atis: (icao) =>
    get(`/api/atis/${encodeURIComponent(icao)}`),

  globe: () =>
    get('/api/globe'),

  stats: () =>
    get('/api/stats'),

  statsMonthly:  () => get('/api/stats/monthly'),
  statsAirports: () => get('/api/stats/airports'),
  statsAircraft: () => get('/api/stats/aircraft'),
  statsRoutes:   () => get('/api/stats/routes'),

  airport: (icao) =>
    get(`/api/airports/${icao}`),

  runways: (icao) =>
    get(`/api/airports/${icao}/runways`),

  status: () =>
    get('/api/status'),

  plan: {
    aircraft:  ()       => get('/api/plan/aircraft'),
    navdata:   ()       => get('/api/plan/navdata'),
    search:    (q)      => get(`/api/plan/airports/search?${qs({ q })}`),
    reachable: (params) => get(`/api/plan/reachable?${qs(params)}`),
    route:     (params) => get(`/api/plan/route?${qs(params)}`),
    simbrief:  (user)   => get(`/api/plan/simbrief?${qs({ user })}`),
    flights:   (params) => get(`/api/plan/flights?${qs(params)}`),
  },

  wsUrl: () => {
    const base = import.meta.env.VITE_API_URL ?? window.location.origin
    return base.replace(/^http/, 'ws') + '/ws/live'
  },
}

// Great-circle helpers for the Plan page maps. Distances are nautical miles.

const RAD = Math.PI / 180
const R_NM = 3440.065

// Point reached from (lat, lon) on initial bearing `brg` after `nm`.
export function destination(lat, lon, brg, nm) {
  const d = nm / R_NM
  const p1 = lat * RAD, l1 = lon * RAD, t = brg * RAD
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(t))
  const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(p1),
                             Math.cos(d) - Math.sin(p1) * Math.sin(p2))
  return [p2 / RAD, ((l2 / RAD + 540) % 360) - 180]
}

// Points along the great circle a → b ([lat, lon] pairs), endpoints included.
export function greatCircle(a, b, n = 48) {
  const [p1, l1, p2, l2] = [a[0] * RAD, a[1] * RAD, b[0] * RAD, b[1] * RAD]
  const d = 2 * Math.asin(Math.sqrt(
    Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2))
  if (d < 1e-6) return [a, b]
  const out = []
  for (let i = 0; i <= n; i++) {
    const f = i / n
    const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d)
    const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2)
    const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2)
    const z = A * Math.sin(p1) + B * Math.sin(p2)
    out.push([Math.atan2(z, Math.hypot(x, y)) / RAD, Math.atan2(y, x) / RAD])
  }
  return out
}

// Ring of points `nm` from the centre, longitudes unwrapped around the centre
// so it draws as one continuous line on Leaflet's repeating world.
export function rangeRing(lat, lon, nm, n = 180) {
  const pts = []
  let prev = lon
  for (let i = 0; i <= n; i++) {
    let [la, lo] = destination(lat, lon, (i * 360) / n, nm)
    lo += 360 * Math.round((prev - lo) / 360)
    prev = lo
    pts.push([la, lo])
  }
  return pts
}

// Unwrap a list of [lat, lon] so consecutive longitudes never jump > 180°.
export function unwrapLatLngs(pts) {
  const out = []
  let prev = null
  for (const [la, lo] of pts) {
    const l = prev == null ? lo : lo + 360 * Math.round((prev - lo) / 360)
    out.push([la, l])
    prev = l
  }
  return out
}

// Great-circle distance in nm between [lat, lon] pairs.
export function distNm(a, b) {
  const [p1, p2] = [a[0] * RAD, b[0] * RAD]
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((b[1] - a[1]) * RAD / 2) ** 2
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)))
}

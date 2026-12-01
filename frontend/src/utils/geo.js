// Antimeridian handling for the 2D Leaflet maps.
//
// Leaflet's CRS is continuous and the basemap wraps sideways, so longitudes
// outside ±180 project cleanly into the neighbouring copy of the world. Raw
// VATSIM longitudes are wrapped into ±180, which means a track crossing the
// dateline steps from +179 to -179 and Leaflet draws that segment straight
// back across the whole map. Unwrapping keeps the track monotonic so it
// carries on into the next copy instead, and alignLng() moves standalone
// points (aircraft, airports, runway labels) into that same copy.
//
// Panning is capped at one extra copy either side (see PAN_BOUNDS) and zooming
// out is capped by components/MapLimits, so the repetition stays useful
// instead of turning into an endless row of worlds.

// Mercator's usable latitude limit, and one spare copy of the world on each
// side — enough to follow any track that crosses the dateline once.
export const PAN_BOUNDS = [[-85.05112878, -360], [85.05112878, 360]]

// Longitude of the copy of `lng` that sits closest to `refLng`.
export function alignLng(lng, refLng) {
  if (lng == null || refLng == null) return lng
  return lng + 360 * Math.round((refLng - lng) / 360)
}

// Copy of `points` whose longitudes never jump more than 180° between
// consecutive points. Unwrapping a prefix gives the same values, so slices of
// the result stay consistent with each other.
export function unwrapTrack(points, key = 'lng') {
  if (points.length < 2) return points
  const out = [points[0]]
  let prev = points[0][key]
  for (let i = 1; i < points.length; i++) {
    const lng = alignLng(points[i][key], prev)
    out.push(lng === points[i][key] ? points[i] : { ...points[i], [key]: lng })
    prev = lng ?? prev
  }
  return out
}

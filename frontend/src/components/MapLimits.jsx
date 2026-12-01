import { useEffect } from 'react'
import { useMap } from 'react-leaflet'

// Caps how far the map can zoom out: at minZoom a single copy of the world
// fills the container width, so zooming out can't stack up a row of repeats.
// The basemap still wraps sideways and PAN_BOUNDS (set on the MapContainer)
// allows one spare copy either side — that's what lets a track crossing the
// dateline carry on into the neighbouring copy instead of snapping back.
//
// World width in pixels is 256 · 2^zoom, so the zoom that covers `width` is
// log2(width / 256), rounded up to stay on Leaflet's integer zoom levels.
export default function MapLimits() {
  const map = useMap()

  useEffect(() => {
    const apply = () => {
      const width = map.getSize().x
      if (!width) return
      map.setMinZoom(Math.max(0, Math.ceil(Math.log2(width / 256))))
    }
    apply()
    map.on('resize', apply)
    return () => map.off('resize', apply)
  }, [map])

  return null
}

// Shared CARTO dark basemap config.
//
// CARTO closed public access to basemaps.cartocdn.com: unauthenticated
// requests still return HTTP 200 with a valid PNG, but the image is an
// "API KEY REQUIRED" watermark, so the failure is silent in the console.
// The auth query param is `key` (`api_key` is ignored and still watermarks).

const KEY = import.meta.env.VITE_CARTO_KEY ?? ''

export const TILE_URL =
  `https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png${KEY ? `?key=${KEY}` : ''}`

export const TILE_ATTRIBUTION =
  '&copy; <a href="https://carto.com/">CARTO</a> | &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'

export const TILE_SUBDOMAINS = 'abcd'

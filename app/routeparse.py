"""
Turn a filed flight plan into map coordinates for the live tracker.

Two sources, best first:
  1. SimBrief: if SIMBRIEF_USER is set and the latest OFP is for the same
     departure / arrival and roughly the same route, its navlog already has
     coordinates for every fix — exact, worldwide.
  2. The filed route string, resolved token by token:
       * lat/lon waypoints (44N160E, 4430N16000E, ARINC 5020N)
       * airports (ICAO)
       * US fixes and airways from FAA CIFP (airways expanded fix by fix)
       * worldwide VOR / NDB / DME from OurAirports
     SIDs/STARs and unresolved fixes are skipped, so the line runs straight
     between the points that did resolve. A name shared by several fixes
     resolves to the one that bends the route least.
"""

import logging
import os
import re
import time

import config  # noqa: F401 — loads .env before the getenv below
from .navrouter import gc_nm

log = logging.getLogger(__name__)

SIMBRIEF_USER = os.getenv("SIMBRIEF_USER", "").strip()
SIMBRIEF_TTL = 300               # s — OFP fetch reused this long
MAX_DETOUR_NM = 400              # a fix further off-route than this is a namesake

_SKIP = {"DCT", "SID", "STAR", "IFR", "VFR", "T", "C"}
_SPEED_LEVEL = re.compile(r"^[NKM]\d{3,4}([FASM]\d{3,4}|VFR)?$")
_COORD = re.compile(r"^(\d{2})(\d{2})?([NS])(\d{2,3})(\d{2})?([EW])$")
_PROC = re.compile(r"^[A-Z]{3,6}\d[A-Z]?$")                    # MOLKA1A, DYAMD5
_AIRWAY = re.compile(r"^[A-Z]{1,2}\d{1,4}[A-Z]?$")             # J115, UL431, Y891, V1

_sb_cache: dict = {"at": 0.0, "ofp": None}


def _coord(tok):
    """Lat/lon waypoint → (lat, lon), or None."""
    m = _COORD.match(tok)
    if m:
        la = int(m[1]) + int(m[2] or 0) / 60
        lo = int(m[4]) + int(m[5] or 0) / 60
        if la <= 90 and lo <= 180:
            return (-la if m[3] == "S" else la, -lo if m[6] == "W" else lo)
    # ARINC 424 short form: 5020N = 50N 020W, 5020E = 50N 020E,
    # 5020S = 50S 020E, 5020W = 50S 020W; 50N20 → lon 120 when letter is 3rd.
    if len(tok) == 5 and tok[:4].isdigit() and tok[4] in "NESW":
        la, lo = int(tok[:2]), int(tok[2:4])
        q = tok[4]
        return (la if q in "NE" else -la, -lo if q in "NW" else lo)
    if len(tok) == 5 and tok[:2].isdigit() and tok[3:].isdigit() and tok[2] in "NESW":
        la, lo = int(tok[:2]), 100 + int(tok[3:])
        q = tok[2]
        return (la if q in "NE" else -la, -lo if q in "NW" else lo)
    return None


def _clean(route):
    """Route string → list of (kind, token)."""
    out = []
    for raw in (route or "").upper().split():
        tok = raw.split("/")[0]
        if not tok or tok in _SKIP or _SPEED_LEVEL.match(tok):
            continue
        if (c := _coord(tok)):
            out.append(("coord", tok, c))
        elif _AIRWAY.match(tok):
            out.append(("airway", tok, None))
        elif _PROC.match(tok):
            out.append(("proc", tok, None))
        elif tok.isalnum():
            out.append(("fix", tok, None))
    return out


def _detour(prev, c, dest):
    return gc_nm(prev[0], prev[1], c[0], c[1]) + gc_nm(c[0], c[1], dest[0], dest[1]) \
        - gc_nm(prev[0], prev[1], dest[0], dest[1])


async def _from_filed(conn, dep, arr, route):
    toks = _clean(route)
    names = sorted({t for k, t, _ in toks if k == "fix"})
    airways = sorted({t for k, t, _ in toks if k == "airway"})

    cands: dict[str, list] = {}
    if names:
        rows = await conn.fetch("""
            SELECT ident, lat, lon, kind FROM nav_points WHERE ident = ANY($1::text[])
            UNION ALL
            SELECT DISTINCT ident, lat, lon, 'fix' FROM nav_airways WHERE ident = ANY($1::text[])
            UNION ALL
            SELECT DISTINCT ident, lat, lon, 'fix' FROM nav_procs WHERE ident = ANY($1::text[])
            UNION ALL
            SELECT icao, latitude, longitude, 'apt' FROM airports WHERE icao = ANY($1::text[])""",
            names)
        for r in rows:
            cands.setdefault(r["ident"], []).append((r["lat"], r["lon"], r["kind"]))

    awy_rows: dict[str, list] = {}
    if airways:
        for r in await conn.fetch(
                "SELECT airway, seq, ident, lat, lon, chain_end FROM nav_airways "
                "WHERE airway = ANY($1::text[]) ORDER BY airway, seq", airways):
            awy_rows.setdefault(r["airway"], []).append(r)

    dest = (arr["lat"], arr["lon"])
    pts = [dict(ident=dep["icao"], lat=dep["lat"], lon=dep["lon"], kind="apt", via=None)]
    unresolved, via = [], None

    for kind, tok, coord in toks:
        if kind == "proc":
            continue
        if kind == "airway":
            via = tok
            continue
        prev = (pts[-1]["lat"], pts[-1]["lon"])
        if kind == "coord":
            best = (coord[0], coord[1], "coord")
        else:
            options = [c for c in cands.get(tok, []) if _detour(prev, c, dest) < MAX_DETOUR_NM]
            best = min(options, key=lambda c: _detour(prev, c, dest), default=None)
        if best is None:
            unresolved.append(tok)   # keep `via`: the next fix may be on the same airway
            continue

        # Expand a CIFP airway between the previous fix and this one.
        if via and via in awy_rows:
            seq = awy_rows[via]
            idents = [r["ident"] for r in seq]
            if pts[-1]["ident"] in idents and tok in idents:
                i, j = idents.index(pts[-1]["ident"]), idents.index(tok)
                step = 1 if j > i else -1
                between = seq[i + step:j:step]
                broken = any(r["chain_end"] for r in seq[min(i, j):max(i, j)])
                if not broken:
                    for r in between:
                        pts.append(dict(ident=r["ident"], lat=r["lat"], lon=r["lon"],
                                        kind="awy", via=via))

        pts.append(dict(ident=tok, lat=best[0], lon=best[1],
                        kind="coord" if kind == "coord" else best[2].lower(), via=via))
        via = None

    pts.append(dict(ident=arr["icao"], lat=arr["lat"], lon=arr["lon"], kind="apt", via=None))
    resolved = sum(1 for k, _, _ in toks if k in ("fix", "coord")) - len(unresolved)
    return pts, resolved, unresolved


async def _simbrief_ofp():
    """Latest OFP for SIMBRIEF_USER, cached briefly. None if unavailable."""
    if not SIMBRIEF_USER:
        return None
    if time.time() - _sb_cache["at"] < SIMBRIEF_TTL:
        return _sb_cache["ofp"]
    from .plan import simbrief   # late import: plan imports navrouter too
    try:
        ofp = await simbrief(SIMBRIEF_USER)
    except Exception as e:
        log.info("SimBrief OFP unavailable: %s", e)
        ofp = None
    _sb_cache.update(at=time.time(), ofp=ofp)
    return ofp


def _route_overlap(a, b):
    ta = {t for k, t, _ in _clean(a) if k in ("fix", "coord")}
    tb = {t for k, t, _ in _clean(b) if k in ("fix", "coord")}
    return len(ta & tb) / len(ta) if ta else 1.0


async def planned_route(conn, dep_icao, arr_icao, route):
    """Resolve a flight plan to map points. None if dep/arr are unknown."""
    rows = {r["icao"]: r for r in await conn.fetch(
        "SELECT icao, latitude AS lat, longitude AS lon FROM airports WHERE icao = ANY($1::text[])",
        [dep_icao, arr_icao])}
    dep, arr = rows.get(dep_icao), rows.get(arr_icao)
    if not dep or not arr:
        return None

    ofp = await _simbrief_ofp()
    if (ofp and ofp["origin"]["icao_code"] == dep_icao
            and ofp["destination"]["icao_code"] == arr_icao
            and _route_overlap(route, ofp["general"]["route"] or "") >= 0.6):
        pts = [dict(ident=dep_icao, lat=dep["lat"], lon=dep["lon"], kind="apt", via=None)]
        for f in ofp["navlog"]:
            if f["ident"] in ("TOC", "TOD") or f["ident"] == arr_icao:
                continue
            pts.append(dict(ident=f["ident"], lat=f["lat"], lon=f["lon"],
                            kind="proc" if f["sid_star"] else "fix", via=f["via"]))
        pts.append(dict(ident=arr_icao, lat=arr["lat"], lon=arr["lon"], kind="apt", via=None))
        return dict(source="simbrief", airac=ofp["params"]["airac"], points=pts,
                    unresolved=[], resolved=len(pts) - 2)

    pts, resolved, unresolved = await _from_filed(conn, dict(dep, icao=dep_icao),
                                                  dict(arr, icao=arr_icao), route)
    return dict(source="filed", airac=None, points=pts, unresolved=unresolved, resolved=resolved)

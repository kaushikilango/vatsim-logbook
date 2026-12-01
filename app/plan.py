"""
Plan page API: destination finder ("where can I get to in N hours"), an
in-house flight planner (FAA CIFP airways for the US, DCT elsewhere) and a
SimBrief bridge for worldwide plans on the current Navigraph AIRAC.
"""

import asyncio
import logging
import math
import re
from collections import Counter
from datetime import datetime, timezone
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, HTTPException, Query

from db import get_db
from . import navrouter, opensky
from .navrouter import bearing, gc_nm

router = APIRouter(prefix="/plan")
log = logging.getLogger(__name__)

# `icao` is the picker ID and normally the ICAO type designator; variants that
# share a designator (A359 ULR) set `type` to what gets filed / sent to SimBrief.
# Typical cruise figures — good enough for planning estimates, not for dispatch.
#   tas kt, fl = typical cruise level, climb fpm, burn kg/h at cruise,
#   rwy = typical minimum runway ft, range nm.
AIRCRAFT = [
    dict(icao="C172", name="Cessna 172",          cat="piston",    tas=115, fl=85,  climb=600,  burn=28,    rwy=2000,  range=600),
    dict(icao="SR22", name="Cirrus SR22",         cat="piston",    tas=175, fl=120, climb=900,  burn=45,    rwy=2500,  range=1000),
    dict(icao="PC12", name="Pilatus PC-12",       cat="turboprop", tas=270, fl=280, climb=1500, burn=200,   rwy=3500,  range=1800),
    dict(icao="TBM9", name="Daher TBM 930/940",   cat="turboprop", tas=320, fl=300, climb=1800, burn=220,   rwy=3000,  range=1700),
    dict(icao="AT76", name="ATR 72-600",          cat="turboprop", tas=275, fl=230, climb=1500, burn=650,   rwy=4000,  range=800),
    dict(icao="DH8D", name="Dash 8 Q400",         cat="turboprop", tas=310, fl=250, climb=1800, burn=800,   rwy=4500,  range=1100),
    dict(icao="CRJ9", name="Bombardier CRJ900",   cat="jet",       tas=450, fl=350, climb=2200, burn=1500,  rwy=6000,  range=1500),
    dict(icao="E175", name="Embraer 175",         cat="jet",       tas=440, fl=350, climb=2200, burn=1500,  rwy=6000,  range=2000),
    dict(icao="A320", name="Airbus A320",         cat="jet",       tas=450, fl=360, climb=2200, burn=2400,  rwy=6500,  range=3000),
    dict(icao="A20N", name="Airbus A320neo",      cat="jet",       tas=450, fl=360, climb=2200, burn=2100,  rwy=6500,  range=3400),
    dict(icao="A321", name="Airbus A321",         cat="jet",       tas=450, fl=350, climb=2000, burn=2700,  rwy=7500,  range=3200),
    dict(icao="B738", name="Boeing 737-800",      cat="jet",       tas=455, fl=360, climb=2200, burn=2500,  rwy=7000,  range=2900),
    dict(icao="B38M", name="Boeing 737 MAX 8",    cat="jet",       tas=453, fl=370, climb=2200, burn=2100,  rwy=6500,  range=3500),
    dict(icao="B752", name="Boeing 757-200",      cat="jet",       tas=460, fl=370, climb=2500, burn=3500,  rwy=7000,  range=3900),
    dict(icao="B763", name="Boeing 767-300ER",    cat="jet",       tas=470, fl=350, climb=2000, burn=5000,  rwy=8000,  range=5900),
    dict(icao="B789", name="Boeing 787-9",        cat="jet",       tas=488, fl=400, climb=2000, burn=5600,  rwy=9000,  range=7500),
    dict(icao="A359", name="Airbus A350-900",     cat="jet",       tas=488, fl=390, climb=2000, burn=5800,  rwy=9000,  range=8000),
    dict(icao="A359U", name="Airbus A350-900ULR", cat="jet",       tas=488, fl=400, climb=2000, burn=5800,  rwy=9500,  range=9700, type="A359"),
    dict(icao="A35K", name="Airbus A350-1000",    cat="jet",       tas=488, fl=390, climb=1900, burn=6800,  rwy=9500,  range=8700),
    dict(icao="B77W", name="Boeing 777-300ER",    cat="jet",       tas=490, fl=350, climb=2000, burn=7500,  rwy=10000, range=7300),
    dict(icao="B748", name="Boeing 747-8",        cat="jet",       tas=493, fl=360, climb=1800, burn=10000, rwy=10000, range=7700),
    dict(icao="A388", name="Airbus A380-800",     cat="jet",       tas=490, fl=370, climb=1800, burn=11000, rwy=10000, range=8000),
]
AIRCRAFT_BY_ICAO = {a["icao"]: a for a in AIRCRAFT}

# Countries whose airspace the FAA CIFP covers (US + territories).
CIFP_COUNTRIES = {"US", "PR", "VI", "GU", "AS", "MP", "UM"}

_graph: navrouter.NavGraph | None = None
_graph_lock = asyncio.Lock()


async def _get_graph():
    global _graph
    async with _graph_lock:
        if _graph is None:
            async with get_db() as conn:
                if not await conn.fetchval("SELECT EXISTS (SELECT 1 FROM nav_airways)"):
                    return None
                rows = [dict(r) for r in await conn.fetch(
                    "SELECT airway, seq, ident, region, lat, lon, level, chain_end FROM nav_airways")]
                meta = {r["key"]: r["value"] for r in await conn.fetch("SELECT key, value FROM nav_meta")}
            _graph = await asyncio.to_thread(navrouter.NavGraph, rows, meta)
            log.info(f"Loaded airway graph: {len(_graph.nodes):,} fixes, AIRAC {meta.get('cycle')}")
    return _graph


_AIRPORT_COLS = """icao, name, latitude AS lat, longitude AS lon, type, municipality AS city,
                   iso_country, country, iata, scheduled_service, elevation_ft"""


async def _airport(conn, icao):
    row = await conn.fetchrow(f"SELECT {_AIRPORT_COLS} FROM airports WHERE icao = $1", icao.upper())
    if not row:
        raise HTTPException(404, f"Unknown airport {icao.upper()}")
    return dict(row)


@router.get("/aircraft")
async def aircraft():
    return AIRCRAFT


@router.get("/navdata")
async def navdata():
    async with get_db() as conn:
        rows = await conn.fetch("SELECT key, value FROM nav_meta")
    return {r["key"]: r["value"] for r in rows}


@router.get("/airports/search")
async def search_airports(q: str = Query(..., min_length=2), limit: int = Query(12, le=50)):
    """Match ICAO/IATA exactly, then city and name prefixes, biggest airports first."""
    q = q.strip()
    async with get_db() as conn:
        rows = await conn.fetch(
            f"""SELECT {_AIRPORT_COLS},
                   CASE WHEN icao = UPPER($1) OR iata = UPPER($1) THEN 0
                        WHEN LOWER(municipality) = LOWER($1) THEN 1
                        WHEN LOWER(municipality) LIKE LOWER($1) || '%' THEN 2
                        ELSE 3 END AS rank,
                   CASE type WHEN 'large_airport' THEN 0 WHEN 'medium_airport' THEN 1
                             WHEN 'small_airport' THEN 2 ELSE 3 END AS size
               FROM airports
               WHERE type IN ('large_airport', 'medium_airport', 'small_airport')
                 AND (icao = UPPER($1) OR iata = UPPER($1)
                      OR LOWER(municipality) LIKE LOWER($1) || '%'
                      OR LOWER(name) LIKE '%' || LOWER($1) || '%')
               ORDER BY rank, size, scheduled_service DESC NULLS LAST, icao
               LIMIT $2""",
            q, limit,
        )
    return [{k: v for k, v in dict(r).items() if k not in ("rank", "size")} for r in rows]


@router.get("/reachable")
async def reachable(
    origin: str,
    max_h: float = Query(3, gt=0, le=24),
    min_h: float = Query(0, ge=0, le=24),
    tas: int = Query(450, ge=60, le=600),
    overhead_min: int = Query(30, ge=0, le=120),
    types: str = Query("large_airport,medium_airport"),
    min_rwy: int = Query(0, ge=0),
    scheduled: bool = False,
    limit: int = Query(1500, le=5000),
):
    """Airports whose estimated block time from origin falls in [min_h, max_h].

    Block time = overhead (taxi + climb/descent losses) + great-circle / TAS,
    in still air.
    """
    type_list = [t for t in types.split(",") if t]
    async with get_db() as conn:
        o = await _airport(conn, origin)
        max_nm = max(0, (max_h * 60 - overhead_min)) / 60 * tas
        # Cheap latitude band first; exact distance below.
        dlat = max_nm / 60
        rows = await conn.fetch(
            f"""SELECT {_AIRPORT_COLS}, r.rwy_ft
                FROM airports a
                LEFT JOIN (SELECT airport_icao, MAX(length_ft) AS rwy_ft
                           FROM runways GROUP BY airport_icao) r ON r.airport_icao = a.icao
                WHERE a.type = ANY($1::text[])
                  AND a.latitude BETWEEN $2 AND $3
                  AND a.icao <> $4
                  AND ($5 = 0 OR COALESCE(r.rwy_ft, 0) >= $5)
                  AND (NOT $6 OR a.scheduled_service)""",
            type_list, o["lat"] - dlat, o["lat"] + dlat, o["icao"], min_rwy, scheduled,
        )

    from poller.poller import network_snapshot
    net = network_snapshot()

    out = []
    for r in rows:
        d = gc_nm(o["lat"], o["lon"], r["lat"], r["lon"])
        block = overhead_min + d / tas * 60
        if min_h * 60 <= block <= max_h * 60:
            item = dict(r)
            item.update(
                dist_nm=round(d), bearing=round(bearing(o["lat"], o["lon"], r["lat"], r["lon"])),
                block_min=round(block),
                atc=net["atc"].get(r["icao"], []),
                traffic=net["traffic"].get(r["icao"], 0),
            )
            out.append(item)
    out.sort(key=lambda x: x["block_min"])
    return {
        "origin": o,
        "max_nm": round(max_nm),
        "min_nm": round(max(0, (min_h * 60 - overhead_min)) / 60 * tas),
        "airports": out[:limit],
        "total": len(out),
        "network_updated": net["updated"],
    }


def _cruise_level(dist_nm, course, requested_ft, ac, floor_ft):
    """Pick a cruise altitude that fits the distance and the semicircular rule.

    Eastbound (000–179°) flies odd thousands, westbound even. A level is
    rejected if climb + descent would take more than 60% of the trip, so
    short hops get sensibly low levels. Never below floor_ft (2,000 ft above
    the higher airport). A requested level is honoured as given.
    """
    if requested_ft:
        return max(requested_ft, floor_ft)
    odd = course < 180
    candidates = [ft for ft in range(ac["fl"] * 100 // 1000 * 1000, 2000, -1000)
                  if ((ft // 1000) % 2 == 1) == odd and ft >= floor_ft]
    for ft in candidates:
        climb, desc = _climb_desc_nm(ft, ac)
        if climb + desc <= 0.6 * dist_nm:
            return ft
    if candidates:
        return candidates[-1]
    # Floor is above the type's usual level: next level of the right parity.
    ft = math.ceil(floor_ft / 1000) * 1000
    return ft if ((ft // 1000) % 2 == 1) == odd else ft + 1000


def _climb_desc_nm(cruise_ft, ac, elev_o=0, elev_d=0):
    climb_kt = ac["tas"] * (0.6 if ac["cat"] == "jet" else 0.75)
    climb = max(0, cruise_ft - elev_o) / ac["climb"] / 60 * climb_kt
    desc = max(0, cruise_ft - elev_d) / 1000 * (3 if ac["cat"] != "piston" else 2.5)
    return climb, desc


def build_plan(legs, ac, tas, requested_ft, orig, dest):
    """Distances, vertical profile, times and fuel for a list of legs."""
    cum = 0.0
    for i, leg in enumerate(legs):
        leg_nm = 0.0 if i == 0 else gc_nm(legs[i - 1]["lat"], legs[i - 1]["lon"], leg["lat"], leg["lon"])
        cum += leg_nm
        leg["leg_nm"] = round(leg_nm, 1)
        leg["cum_nm"] = round(cum, 1)
    total = cum
    course = bearing(orig["lat"], orig["lon"], dest["lat"], dest["lon"])
    ac = dict(ac, tas=tas)
    eo, ed = orig.get("elevation_ft") or 0, dest.get("elevation_ft") or 0
    cruise = _cruise_level(total, course, requested_ft, ac, max(eo, ed) + 2000)
    climb_nm, desc_nm = _climb_desc_nm(cruise, ac, eo, ed)
    scale = min(1.0, total / max(1, climb_nm + desc_nm))   # very short hops
    climb_nm, desc_nm = climb_nm * scale, desc_nm * scale
    top = eo + (cruise - eo) * scale if scale < 1 else cruise
    toc, tod = climb_nm, total - desc_nm

    def alt_at(d):
        if d <= toc:
            return eo + (top - eo) * (d / toc if toc else 1)
        if d >= tod:
            return ed + (top - ed) * ((total - d) / desc_nm if desc_nm else 0)
        return top

    for leg in legs:
        leg["alt_ft"] = int(round(alt_at(leg["cum_nm"]) / 100) * 100)
    legs[0]["alt_ft"], legs[-1]["alt_ft"] = eo, ed

    jet = ac["cat"] == "jet"
    climb_kt = tas * (0.6 if jet else 0.75)
    desc_kt = tas * 0.8
    cruise_nm = max(0.0, total - climb_nm - desc_nm)
    t_climb = climb_nm / climb_kt * 60
    t_cruise = cruise_nm / tas * 60
    t_desc = desc_nm / desc_kt * 60
    taxi_out, taxi_in = (15, 7) if ac["cat"] != "piston" else (8, 5)
    air = t_climb + t_cruise + t_desc
    burn = ac["burn"] / 60   # kg per minute at cruise

    trip = burn * (t_climb * 1.6 + t_cruise + t_desc * 0.4)
    taxi = burn * 0.25 * taxi_out
    contingency = trip * 0.05
    alternate = burn * 30                    # 30 min allowance — no alternate routing
    reserve = burn * (45 if ac["cat"] == "piston" else 30) * 0.9
    takeoff = trip + contingency + alternate + reserve

    profile = [
        dict(d=0, alt=eo, label=orig["icao"]),
        dict(d=round(toc, 1), alt=round(top), label="T/C"),
        dict(d=round(tod, 1), alt=round(top), label="T/D"),
        dict(d=round(total, 1), alt=ed, label=dest["icao"]),
    ]
    return dict(
        distance_nm=round(total),
        gc_nm=round(gc_nm(orig["lat"], orig["lon"], dest["lat"], dest["lon"])),
        cruise_ft=cruise,
        cruise_label=f"FL{cruise // 100:03d}" if cruise >= 18000 else f"{cruise:,} ft",
        course=round(course),
        profile=profile,
        times=dict(taxi_out=taxi_out, climb=round(t_climb), cruise=round(t_cruise),
                   descent=round(t_desc), taxi_in=taxi_in, air=round(air),
                   block=round(air + taxi_out + taxi_in)),
        fuel=dict(taxi=round(taxi), trip=round(trip), contingency=round(contingency),
                  alternate=round(alternate), reserve=round(reserve),
                  takeoff=round(takeoff), ramp=round(takeoff + taxi),
                  landing=round(takeoff - trip), units="kg"),
    )


def _simbrief_url(orig, dest, ac_type, route, cruise_ft):
    q = dict(orig=orig, dest=dest, type=ac_type, route=route, fl=cruise_ft)
    return "https://dispatch.simbrief.com/options/custom?" + urlencode(q)


@router.get("/route")
async def plan_route(
    orig: str,
    dest: str,
    type: str = "A320",
    fl: int | None = Query(None, ge=10, le=510, description="Requested cruise flight level"),
    tas: int | None = Query(None, ge=60, le=600),
):
    ac = AIRCRAFT_BY_ICAO.get(type.upper(), AIRCRAFT_BY_ICAO["A320"])
    tas = tas or ac["tas"]
    requested_ft = fl * 100 if fl else None
    async with get_db() as conn:
        o = await _airport(conn, orig)
        d = await _airport(conn, dest)
        if o["icao"] == d["icao"]:
            raise HTTPException(400, "Departure and arrival are the same airport")
        sid_rows = star_rows = []
        in_cifp = o["iso_country"] in CIFP_COUNTRIES and d["iso_country"] in CIFP_COUNTRIES
        if in_cifp:
            sid_rows = [dict(r) for r in await conn.fetch(
                "SELECT * FROM nav_procs WHERE airport = $1 AND kind = 'SID'", o["icao"])]
            star_rows = [dict(r) for r in await conn.fetch(
                "SELECT * FROM nav_procs WHERE airport = $1 AND kind = 'STAR'", d["icao"])]

    notes = []
    result = None
    graph = await _get_graph() if in_cifp else None
    gc = gc_nm(o["lat"], o["lon"], d["lat"], d["lon"])
    high = (requested_ft or ac["fl"] * 100) >= 18000

    if in_cifp and graph is None:
        notes.append("No CIFP navdata imported yet — run import_cifp.py. Showing a direct route.")
    elif in_cifp and gc < 40:
        notes.append("Short hop — filed direct.")
    elif in_cifp:
        result = await asyncio.to_thread(navrouter.find_route, graph, o, d, sid_rows, star_rows, high)
        if result and sum(navrouter.gc_nm(a["lat"], a["lon"], b["lat"], b["lon"])
                          for a, b in zip(result["legs"], result["legs"][1:])) > gc * 1.6 + 80:
            notes.append("Airway route was much longer than direct, so filed direct instead.")
            result = None
        elif not result:
            notes.append("No airway route found between these airports — showing a direct route.")
    else:
        notes.append("In-house airway routing covers US airspace only (FAA CIFP). "
                     "Showing a direct route — use SimBrief for a full worldwide plan.")

    if result:
        legs, route = result["legs"], result["route"]
        source = "cifp"
        if not result["sid"]:
            notes.append(f"No SID found for {o['icao']}; joined the airway network direct.")
        if not result["star"]:
            notes.append(f"No STAR found for {d['icao']}; leaves the airway network direct.")
    else:
        legs = [dict(ident=o["icao"], lat=o["lat"], lon=o["lon"], via=None, kind="apt"),
                dict(ident=d["icao"], lat=d["lat"], lon=d["lon"], via="DCT", kind="apt")]
        route, source = "DCT", "dct"

    plan = build_plan(legs, ac, tas, requested_ft, o, d)
    meta = graph.meta if graph else {}
    return dict(
        source=source,
        airac=meta.get("cycle"),
        airac_effective=meta.get("effective"),
        aircraft=dict(ac, tas=tas),
        orig=o, dest=d,
        route=route,
        sid=result["sid"]["name"] if result and result["sid"] else None,
        star=result["star"]["name"] if result and result["star"] else None,
        legs=legs,
        notes=notes,
        simbrief_url=_simbrief_url(o["icao"], d["icao"], ac.get("type", ac["icao"]),
                                   route if route != "DCT" else "", plan["cruise_ft"]),
        **plan,
    )


# ── Real-world flight numbers ───────────────────────────────────────────────
# Two sources, merged per callsign:
#   * OpenSky (app/opensky.py): flights actually seen on this pair in the last
#     few days, with departure times and airframes. Fetched on demand, cached.
#   * VRS standing-data (import_routes.py): long-term callsign → route table,
#     covers pairs OpenSky missed but can be stale.

_CALLSIGN_RE = re.compile(r"^([A-Z]{3})(\d[A-Z0-9]{0,4})$")


def _num_key(number):
    """Plain flight numbers first (numerically), then alphanumeric ATC callsigns."""
    digits = "".join(c for c in number if c.isdigit())
    return (not number.isdigit(), int(digits) if digits else 1 << 30, number)


def _recent_summary(rows):
    """Collapse one callsign's OpenSky sightings into display fields."""
    times = sorted(r["first_seen"] for r in rows)
    hhmm = [opensky.utc_hhmm(t) for t in times]
    return dict(
        count=len(times),
        last_seen=datetime.fromtimestamp(times[-1], timezone.utc).isoformat(),
        dep_utc=Counter(hhmm).most_common(1)[0][0],
        types=sorted({r["type"] for r in rows if r["type"]}),
        regs=sorted({r["reg"] for r in rows if r["reg"]})[:5],
    )


@router.get("/flights")
async def real_flights(orig: str, dest: str, include_other: bool = False):
    """Real-world airline callsigns for orig→dest (any aircraft).

    A multi-stop VRS callsign (e.g. WSSS-EDDF-KJFK) is listed for each leg it
    flies; `nonstop` is false when the leg is part of a longer routing.
    """
    orig, dest = orig.strip().upper(), dest.strip().upper()
    async with get_db() as conn:
        o = await conn.fetchrow("SELECT type, scheduled_service FROM airports WHERE icao = $1", orig)
        d_ok = await conn.fetchval("SELECT EXISTS (SELECT 1 FROM airports WHERE icao = $1)", dest)
    if not o or not d_ok:
        raise HTTPException(404, "Unknown airport")

    # Only spend OpenSky credits on airports airlines actually use.
    if o["scheduled_service"] or o["type"] == "large_airport":
        osky = await opensky.ensure_departures(orig)
    else:
        osky = dict(status="skipped", fetched_at=None)
    osky["days"] = opensky.WINDOW_DAYS

    async with get_db() as conn:
        vrs_loaded = await conn.fetchval("SELECT EXISTS (SELECT 1 FROM route_legs)")
        vrs = await conn.fetch(
            """SELECT DISTINCT ON (callsign) callsign, airline, number, routing, kind
                 FROM route_legs WHERE dep = $1 AND arr = $2 ORDER BY callsign""",
            orig, dest)
        seen = await conn.fetch(
            """SELECT f.callsign, f.first_seen, a.type, a.reg
                 FROM opensky_flights f LEFT JOIN aircraft_db a ON a.icao24 = f.icao24
                WHERE f.origin = $1 AND f.dest = $2""",
            orig, dest)

        by_cs = {r["callsign"]: dict(r) for r in vrs}
        recent = {}
        for r in seen:
            recent.setdefault(r["callsign"], []).append(r)
        # OpenSky callsigns VRS doesn't know: keep those with an airline prefix.
        for cs in recent.keys() - by_cs.keys():
            if m := _CALLSIGN_RE.match(cs):
                by_cs[cs] = dict(callsign=cs, airline=m[1], number=m[2],
                                 routing=f"{orig}-{dest}", kind="scheduled", _icao=m[1])
        airlines = {r["code"]: r for r in await conn.fetch(
            "SELECT code, name, icao, iata FROM airlines WHERE code = ANY($1::text[])",
            list({r["airline"] for r in by_cs.values()}))}
        # Fall back to ICAO-designator match for OpenSky-only prefixes.
        missing = [r["airline"] for r in by_cs.values() if r["airline"] not in airlines]
        if missing:
            for r in await conn.fetch(
                    "SELECT DISTINCT ON (icao) code, name, icao, iata FROM airlines "
                    "WHERE icao = ANY($1::text[]) ORDER BY icao, code", missing):
                airlines[r["icao"]] = r

    # VRS rows always; OpenSky-only rows only if the prefix is a known airline
    # (drops registrations, military and other non-airline callsigns).
    rows = [r for r in by_cs.values() if "_icao" not in r or r["airline"] in airlines]
    hidden = sum(1 for r in rows if r["kind"] != "scheduled")
    if not include_other:
        rows = [r for r in rows if r["kind"] == "scheduled"]

    groups = {}
    for r in rows:
        a = airlines.get(r["airline"])
        g = groups.setdefault(r["airline"], dict(
            code=r["airline"], name=(a and a["name"]) or r["airline"],
            icao=a and a["icao"], iata=a and a["iata"], flights=[], recent=0))
        rec = _recent_summary(recent[r["callsign"]]) if r["callsign"] in recent else None
        g["recent"] += bool(rec)
        iata = a and a["iata"]
        g["flights"].append(dict(
            callsign=r["callsign"],
            # Alphanumeric ATC callsigns (BAW13K) have no IATA equivalent.
            flight_no=f"{iata}{r['number']}" if iata and r["number"].isdigit() else None,
            number=r["number"],
            routing=r["routing"],
            nonstop=r["routing"] == f"{orig}-{dest}",
            kind=r["kind"],
            recent=rec,
            source="opensky" if "_icao" in r else "vrs",
        ))
    for g in groups.values():
        g["flights"].sort(key=lambda f: (f["recent"] is None, not f["nonstop"], _num_key(f["number"])))
    ordered = sorted(groups.values(), key=lambda g: (-g["recent"], -len(g["flights"]), g["name"]))
    return dict(
        available=vrs_loaded or osky["status"] == "ok",
        airlines=ordered,
        total=len(rows),
        recent=sum(g["recent"] for g in ordered),
        hidden=hidden,
        opensky=osky,
    )


# ── SimBrief bridge ─────────────────────────────────────────────────────────

def _v(x):
    """SimBrief's XML→JSON turns empty elements into {} — normalise to None."""
    if isinstance(x, dict) and not x:
        return None
    return x


def _num(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def _pick(src, keys):
    src = src or {}
    return {k: _v(src.get(k)) for k in keys}


@router.get("/simbrief")
async def simbrief(user: str = Query(..., min_length=1)):
    """Latest OFP for a SimBrief username or numeric pilot ID."""
    user = user.strip()
    param = "userid" if user.isdigit() else "username"
    try:
        async with httpx.AsyncClient(timeout=20) as client:
            r = await client.get("https://www.simbrief.com/api/xml.fetcher.php",
                                 params={param: user, "json": "1"})
        data = r.json()
    except Exception as e:
        raise HTTPException(502, f"Couldn't reach SimBrief: {e}")
    status = (data.get("fetch") or {}).get("status", "")
    if status != "Success":
        raise HTTPException(404, status or "SimBrief returned no flight plan")

    fixes = (data.get("navlog") or {}).get("fix") or []
    if isinstance(fixes, dict):
        fixes = [fixes]
    navlog = []
    for f in fixes:
        lat, lon = _num(f.get("pos_lat")), _num(f.get("pos_long"))
        if lat is None or lon is None:
            continue
        navlog.append(dict(
            ident=_v(f.get("ident")), name=_v(f.get("name")), type=_v(f.get("type")),
            via=_v(f.get("via_airway")), stage=_v(f.get("stage")),
            sid_star=f.get("is_sid_star") == "1",
            lat=lat, lon=lon,
            alt_ft=_num(f.get("altitude_feet")),
            leg_nm=_num(f.get("distance")),
            time_total=_num(f.get("time_total")),
            fuel_onboard=_num(f.get("fuel_plan_onboard")),
            wind_dir=_num(f.get("wind_dir")), wind_spd=_num(f.get("wind_spd")),
            oat=_num(f.get("oat")), gs=_num(f.get("groundspeed")),
        ))
    cum = 0.0
    for fx in navlog:
        cum += fx["leg_nm"] or 0
        fx["cum_nm"] = round(cum, 1)

    apt_keys = ["icao_code", "iata_code", "name", "pos_lat", "pos_long", "elevation",
                "plan_rwy", "trans_alt", "trans_level", "metar"]
    files = data.get("files") or {}
    pdf = (files.get("pdf") or {}).get("link")
    prefile = ((data.get("prefile") or {}).get("vatsim") or {}).get("link")
    return dict(
        params=_pick(data.get("params"), ["airac", "units", "time_generated", "request_id"]),
        general=_pick(data.get("general"), [
            "icao_airline", "flight_number", "route", "initial_altitude", "stepclimb_string",
            "cruise_profile", "costindex", "air_distance", "route_distance", "gc_distance",
            "avg_wind_comp", "avg_wind_dir", "avg_wind_spd", "cruise_tas", "cruise_mach",
            "passengers"]),
        origin=_pick(data.get("origin"), apt_keys),
        destination=_pick(data.get("destination"), apt_keys),
        alternate=_pick(data.get("alternate"), apt_keys),
        aircraft=_pick(data.get("aircraft"), ["icaocode", "name", "reg"]),
        fuel=_pick(data.get("fuel"), [
            "taxi", "enroute_burn", "contingency", "alternate_burn", "reserve", "extra",
            "min_takeoff", "plan_takeoff", "plan_ramp", "plan_landing"]),
        times=_pick(data.get("times"), [
            "est_time_enroute", "est_block", "sched_out", "sched_off", "sched_on", "sched_in",
            "taxi_out", "taxi_in"]),
        weights=_pick(data.get("weights"), [
            "pax_count", "cargo", "payload", "est_zfw", "max_zfw", "est_tow", "max_tow",
            "est_ldw", "max_ldw"]),
        atc=_pick(data.get("atc"), ["callsign", "flightplan_text", "route"]),
        navlog=navlog,
        pdf=(files.get("directory") or "") + pdf if pdf else None,
        vatsim_prefile=prefile,
    )

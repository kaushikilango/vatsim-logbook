import asyncio
import logging
from datetime import datetime, timezone
from typing import Callable, Awaitable

from config import VATSIM_CID, POLL_INTERVAL
from db import get_db
from poller.client import fetch_vatsim_data

log = logging.getLogger(__name__)

_last_timestamp: str | None = None
_active_flight_id: int | None = None
_ws_broadcast: Callable[[dict], Awaitable[None]] | None = None


def set_broadcast(fn: Callable[[dict], Awaitable[None]]):
    global _ws_broadcast
    _ws_broadcast = fn


# Per-airport view of the whole network, refreshed every poll, for the Plan
# page: which positions are staffed and how many pilots are filed in/out.
_FACILITY = {2: "DEL", 3: "GND", 4: "TWR", 5: "APP"}
_FACILITY_ORDER = ["DEL", "GND", "TWR", "APP", "ATIS"]
_network: dict = {"atc": {}, "traffic": {}, "updated": None}
_atis: dict[str, list] = {}   # airport → VATSIM ATIS stations (text, letter, freq)


def _callsign_airport(callsign: str) -> str | None:
    """EGLL_TWR -> EGLL; US callsigns drop the K (JFK_TWR -> KJFK)."""
    prefix = callsign.split("_")[0].upper()
    if len(prefix) == 4 and prefix.isalpha():
        return prefix
    if len(prefix) == 3 and prefix.isalpha():
        return "K" + prefix
    return None


def _index_network(data: dict, ts: str):
    global _network, _atis
    atc: dict[str, set] = {}
    for c in data.get("controllers", []):
        pos = _FACILITY.get(c.get("facility"))
        apt = _callsign_airport(c.get("callsign", ""))
        if pos and apt:
            atc.setdefault(apt, set()).add(pos)
    atis: dict[str, list] = {}
    for a in data.get("atis", []):
        apt = _callsign_airport(a.get("callsign", ""))
        if apt:
            atc.setdefault(apt, set()).add("ATIS")
            cs = a.get("callsign", "").upper()
            atis.setdefault(apt, []).append({
                "callsign": cs,
                # KDCA_D_ATIS / KDCA_A_ATIS → departure / arrival ATIS
                "type": "dep" if "_D_" in cs else "arr" if "_A_" in cs else "combined",
                "code": a.get("atis_code"),
                "frequency": a.get("frequency"),
                "text": " ".join(a.get("text_atis") or []),
                "updated": a.get("last_updated"),
            })
    _atis = atis
    traffic: dict[str, int] = {}
    for p in data.get("pilots", []):
        fp = p.get("flight_plan") or {}
        for apt in {fp.get("departure"), fp.get("arrival")} - {None, ""}:
            traffic[apt] = traffic.get(apt, 0) + 1
    _network = {
        "atc": {k: [p for p in _FACILITY_ORDER if p in v] for k, v in atc.items()},
        "traffic": traffic,
        "updated": ts,
    }


def network_snapshot() -> dict:
    return _network


def atis_snapshot(icao: str) -> list:
    return _atis.get(icao, [])


# This pilot's prefiled flight plan (VATSIM `prefiles`, keyed by CID), shown
# on the live tracker before connecting. Disappears from the feed on connect.
_prefile: dict | None = None
_PREFILE_KEYS = ["flight_rules", "aircraft", "aircraft_short", "departure", "arrival",
                 "alternate", "cruise_tas", "altitude", "deptime", "enroute_time",
                 "fuel_time", "route", "remarks"]


def prefile_snapshot() -> dict | None:
    return _prefile


async def _update_prefile(data: dict):
    global _prefile
    pre = next((p for p in data.get("prefiles", []) if p.get("cid") == VATSIM_CID), None)
    new = None
    if pre:
        fp = pre.get("flight_plan") or {}
        new = {"callsign": pre.get("callsign"), "last_updated": pre.get("last_updated"),
               **{k: fp.get(k) for k in _PREFILE_KEYS}}
    if new != _prefile:
        _prefile = new
        log.info("Prefile %s", f"{new['callsign']} {new['departure']}→{new['arrival']}" if new else "cleared")
        if _ws_broadcast:
            await _ws_broadcast({"type": "prefile", "prefile": new})


async def restore_state():
    """On server restart, find any flight left open in the DB and resume it."""
    global _active_flight_id
    async with get_db() as conn:
        row = await conn.fetchrow(
            """SELECT id FROM flights
               WHERE cid = $1 AND logoff_time IS NULL
               ORDER BY logon_time DESC LIMIT 1""",
            VATSIM_CID,
        )
    if row:
        _active_flight_id = row["id"]
        log.info(f"Restored active flight_id={_active_flight_id}")


async def poll_once():
    global _last_timestamp, _active_flight_id

    data = await fetch_vatsim_data()
    ts = data["general"]["update_timestamp"]
    if ts == _last_timestamp:
        return
    _last_timestamp = ts
    _index_network(data, ts)
    await _update_prefile(data)

    me = next((p for p in data["pilots"] if p["cid"] == VATSIM_CID), None)

    async with get_db() as conn:
        if me:
            _active_flight_id = await _ensure_flight(conn, me)
            await _insert_position(conn, _active_flight_id, me, ts)
            await _update_stats(conn, _active_flight_id, me)
            if _ws_broadcast:
                await _ws_broadcast({
                    "type": "position",
                    "flight_id": _active_flight_id,
                    "callsign": me["callsign"],
                    "lat": me["latitude"],
                    "lng": me["longitude"],
                    "altitude": me["altitude"],
                    "groundspeed": me["groundspeed"],
                    "heading": me["heading"],
                    "transponder": me.get("transponder"),
                    "timestamp": ts,
                })
        elif _active_flight_id is not None:
            await _close_flight(conn, _active_flight_id)
            log.info(f"Flight {_active_flight_id} closed (pilot went offline)")
            _active_flight_id = None
            if _ws_broadcast:
                await _ws_broadcast({"type": "offline"})


async def _close_flight(conn, flight_id: int):
    row = await conn.fetchrow(
        "SELECT MIN(timestamp) AS first_ts, MAX(timestamp) AS last_ts FROM positions WHERE flight_id = $1",
        flight_id,
    )
    if row and row["last_ts"]:
        dep_t  = row["first_ts"]
        arr_t  = row["last_ts"]
        logoff = arr_t
    else:
        dep_t  = None
        arr_t  = None
        logoff = datetime.now(timezone.utc).isoformat()
    await conn.execute(
        """UPDATE flights
           SET logoff_time = $1, dep_time = $2, arr_time = $3
           WHERE id = $4 AND logoff_time IS NULL""",
        logoff, dep_t, arr_t, flight_id,
    )


async def _update_flight_plan(conn, flight_id: int, fp: dict):
    """Update flight plan fields if the pilot has a non-empty plan."""
    if not fp or not any(fp.get(k) for k in ("departure", "arrival", "aircraft", "route")):
        return
    await conn.execute(
        """UPDATE flights SET
               departure      = $1,
               arrival        = $2,
               alternate      = $3,
               aircraft       = $4,
               aircraft_short = $5,
               flight_rules   = $6,
               route          = $7,
               planned_alt    = $8,
               cruise_tas     = $9
           WHERE id = $10""",
        fp.get("departure"), fp.get("arrival"), fp.get("alternate"),
        fp.get("aircraft"), fp.get("aircraft_short"),
        fp.get("flight_rules"), fp.get("route"),
        _safe_int(fp.get("altitude")), _safe_int(fp.get("cruise_tas")),
        flight_id,
    )


async def _ensure_flight(conn, pilot: dict) -> int:
    global _active_flight_id
    logon = pilot["logon_time"]

    if _active_flight_id is not None:
        row = await conn.fetchrow(
            "SELECT id FROM flights WHERE id = $1 AND logon_time = $2",
            _active_flight_id, logon,
        )
        if row:
            # Update the flight plan in case it was filed (or amended) after connecting
            fp = pilot.get("flight_plan") or {}
            await _update_flight_plan(conn, _active_flight_id, fp)
            return _active_flight_id
        await _close_flight(conn, _active_flight_id)
        log.info(f"Auto-closed stale flight {_active_flight_id} (new logon detected)")
        _active_flight_id = None

    fp = pilot.get("flight_plan") or {}

    # Reconnect detection: if the same callsign closed within 30 min, reopen it.
    # Departure/arrival are NOT required to match — VATSIM often returns an empty
    # flight plan on reconnect, which would cause a false mismatch.
    recent = await conn.fetchrow(
        """SELECT id FROM flights
           WHERE cid = $1 AND callsign = $2
             AND logoff_time IS NOT NULL
             AND logoff_time::timestamptz > NOW() - INTERVAL '30 minutes'
           ORDER BY logoff_time DESC LIMIT 1""",
        pilot["cid"], pilot["callsign"],
    )
    if recent:
        fid = recent["id"]
        # Reopen the flight; also clear arr_time so a mid-flight reconnect
        # doesn't leave a premature arrival timestamp on the record.
        await conn.execute(
            "UPDATE flights SET logon_time = $1, logoff_time = NULL, arr_time = NULL WHERE id = $2",
            logon, fid,
        )
        # Also sync the flight plan in case it was filed since the last session
        await _update_flight_plan(conn, fid, fp)
        log.info(f"Reconnect detected — resumed flight id={fid} {pilot['callsign']}")
        return fid

    row = await conn.fetchrow(
        """INSERT INTO flights
           (cid, callsign, server, pilot_rating, logon_time,
            departure, arrival, alternate, aircraft, aircraft_short,
            flight_rules, route, planned_alt, cruise_tas)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING id""",
        pilot["cid"], pilot["callsign"], pilot.get("server"),
        pilot.get("pilot_rating"), logon,
        fp.get("departure"), fp.get("arrival"), fp.get("alternate"),
        fp.get("aircraft"), fp.get("aircraft_short"),
        fp.get("flight_rules"), fp.get("route"),
        _safe_int(fp.get("altitude")), _safe_int(fp.get("cruise_tas")),
    )
    fid = row["id"]
    log.info(
        f"New flight id={fid} {pilot['callsign']} "
        f"{fp.get('departure', '?')}→{fp.get('arrival', '?')}"
    )
    return fid


async def _insert_position(conn, flight_id: int, pilot: dict, ts: str):
    await conn.execute(
        """INSERT INTO positions
           (flight_id, timestamp, latitude, longitude, altitude,
            groundspeed, heading, transponder, qnh_mb)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (flight_id, timestamp) DO NOTHING""",
        flight_id, ts,
        pilot["latitude"], pilot["longitude"], pilot["altitude"],
        pilot["groundspeed"], pilot["heading"],
        pilot.get("transponder"), pilot.get("qnh_mb"),
    )
    # Record first position timestamp as departure time
    await conn.execute(
        "UPDATE flights SET dep_time = $1 WHERE id = $2 AND dep_time IS NULL",
        ts, flight_id,
    )


async def _update_stats(conn, flight_id: int, pilot: dict):
    await conn.execute(
        """UPDATE flights
           SET max_altitude = GREATEST(max_altitude, $1),
               max_gs       = GREATEST(max_gs, $2)
           WHERE id = $3""",
        pilot["altitude"], pilot["groundspeed"], flight_id,
    )


def _safe_int(val):
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


async def run_poller():
    log.info(f"Poller started — CID={VATSIM_CID}, interval={POLL_INTERVAL}s")
    await restore_state()
    while True:
        try:
            await poll_once()
        except Exception as e:
            log.error(f"Poll error: {e}", exc_info=True)
        await asyncio.sleep(POLL_INTERVAL)

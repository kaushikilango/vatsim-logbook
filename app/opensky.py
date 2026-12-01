"""
Recently flown departures from the OpenSky Network, cached per origin airport.

OpenSky's /flights/departure endpoint returns every flight its ADS-B network
saw leave an airport, with an estimated arrival airport. One fetch covers all
destinations from that origin, so results are stored and reused for a day.

Limits (as of Dec 2026): a query may span at most 2 UTC-day partitions and
every call costs 30 of the account's ~4000 daily credits. We fetch the last
~4 days in two calls and cap calls per UTC day (OPENSKY_DAILY_CALLS) so a
public page can't drain the allowance.

Credentials: OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET (API client from the
OpenSky account page) in .env. Without them, lookups report "not_configured".
"""

import asyncio
import logging
import os
import time
from collections import defaultdict
from datetime import datetime, timezone

import httpx

import config  # noqa: F401 — loads .env before the getenv calls below
from db import get_db

log = logging.getLogger(__name__)

TOKEN_URL = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token"
API = "https://opensky-network.org/api"

CLIENT_ID = os.getenv("OPENSKY_CLIENT_ID", "")
CLIENT_SECRET = os.getenv("OPENSKY_CLIENT_SECRET", "")
DAILY_CALL_CAP = int(os.getenv("OPENSKY_DAILY_CALLS", "100"))
MIN_CREDITS_LEFT = 200          # stop before OpenSky itself starts refusing
REFRESH_S = 24 * 3600           # successful fetch is reused this long
RETRY_FAILED_S = 3600           # failed fetch is retried after this long
WINDOW_DAYS = 4                 # two 2-day partitions
DAY = 86400

_token: str | None = None
_token_exp = 0.0
_token_lock = asyncio.Lock()
_airport_locks: dict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
_credits_left: int | None = None


class _OutOfCredits(Exception):
    pass


def configured() -> bool:
    return bool(CLIENT_ID and CLIENT_SECRET)


async def _get_token(client: httpx.AsyncClient) -> str:
    global _token, _token_exp
    async with _token_lock:
        if _token and time.time() < _token_exp - 60:
            return _token
        r = await client.post(TOKEN_URL, data=dict(
            grant_type="client_credentials", client_id=CLIENT_ID, client_secret=CLIENT_SECRET))
        r.raise_for_status()
        body = r.json()
        _token, _token_exp = body["access_token"], time.time() + body.get("expires_in", 1800)
        return _token


async def _departures(client, airport, begin, end):
    global _credits_left
    token = await _get_token(client)
    r = await client.get(f"{API}/flights/departure",
                         params=dict(airport=airport, begin=begin, end=end),
                         headers={"Authorization": f"Bearer {token}"})
    if (rem := r.headers.get("x-rate-limit-remaining")) is not None:
        _credits_left = int(rem)
    if r.status_code == 404:        # OpenSky's "no flights in this interval"
        return []
    if r.status_code == 429:
        raise _OutOfCredits()
    r.raise_for_status()
    return r.json()


async def _count_call(conn):
    await conn.execute("""
        INSERT INTO opensky_usage (day, calls) VALUES (CURRENT_DATE, 1)
        ON CONFLICT (day) DO UPDATE SET calls = opensky_usage.calls + 1""")


def _windows(now):
    """Day-aligned 2-day windows covering the last WINDOW_DAYS days."""
    today = now - now % DAY
    out = []
    for k in range(0, WINDOW_DAYS, 2):
        begin = today - (k + 1) * DAY
        out.append((begin, min(begin + 2 * DAY - 1, now)))
    return out


async def ensure_departures(airport: str) -> dict:
    """Make sure recent departures for `airport` are cached; return a status.

    status: ok | not_configured | capped | error. `fetched_at` is when the
    cached data (if any) was fetched.
    """
    if not configured():
        return dict(status="not_configured", fetched_at=None)

    async with _airport_locks[airport]:
        async with get_db() as conn:
            row = await conn.fetchrow(
                "SELECT fetched_at, ok, EXTRACT(EPOCH FROM now() - fetched_at) AS age "
                "FROM opensky_fetch WHERE airport = $1", airport)
            if row and row["age"] < (REFRESH_S if row["ok"] else RETRY_FAILED_S):
                return dict(status="ok" if row["ok"] else "error",
                            fetched_at=row["fetched_at"].isoformat() if row["ok"] else None)
            cached = row["fetched_at"].isoformat() if row and row["ok"] else None

            used = await conn.fetchval("SELECT calls FROM opensky_usage WHERE day = CURRENT_DATE") or 0
            windows = _windows(int(time.time()))
            if (used + len(windows) > DAILY_CALL_CAP
                    or (_credits_left is not None and _credits_left < MIN_CREDITS_LEFT)):
                return dict(status="capped", fetched_at=cached)

            flights = []
            try:
                async with httpx.AsyncClient(timeout=60) as client:
                    for begin, end in windows:
                        await _count_call(conn)
                        flights += await _departures(client, airport, begin, end)
            except _OutOfCredits:
                log.warning("OpenSky credits exhausted")
                return dict(status="capped", fetched_at=cached)
            except Exception as e:
                log.warning("OpenSky departures %s failed: %s", airport, e)
                await conn.execute("""
                    INSERT INTO opensky_fetch (airport, fetched_at, ok) VALUES ($1, now(), FALSE)
                    ON CONFLICT (airport) DO UPDATE SET fetched_at = now(), ok = FALSE""", airport)
                return dict(status="error", fetched_at=None)

            records = {
                (f["estArrivalAirport"], cs, f.get("icao24"), f["firstSeen"])
                for f in flights
                if (cs := (f.get("callsign") or "").strip())
                and f.get("estArrivalAirport") and f["estArrivalAirport"] != airport
            }
            async with conn.transaction():
                await conn.execute("DELETE FROM opensky_flights WHERE origin = $1", airport)
                await conn.copy_records_to_table(
                    "opensky_flights", records=[(airport, *r) for r in records],
                    columns=["origin", "dest", "callsign", "icao24", "first_seen"])
                fetched = await conn.fetchval("""
                    INSERT INTO opensky_fetch (airport, fetched_at, ok) VALUES ($1, now(), TRUE)
                    ON CONFLICT (airport) DO UPDATE SET fetched_at = now(), ok = TRUE
                    RETURNING fetched_at""", airport)
            log.info("OpenSky: %d departures from %s (%s credits left)",
                     len(records), airport, _credits_left)
            return dict(status="ok", fetched_at=fetched.isoformat())


def utc_hhmm(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%H%M")

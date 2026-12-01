import asyncpg
from config import DATABASE_URL

_pool: asyncpg.Pool | None = None

_CREATE_AIRPORTS = """
CREATE TABLE IF NOT EXISTS airports (
    icao      TEXT PRIMARY KEY,
    name      TEXT,
    latitude  DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    type      TEXT
)
"""

_CREATE_FLIGHTS = """
CREATE TABLE IF NOT EXISTS flights (
    id             SERIAL PRIMARY KEY,
    cid            INTEGER NOT NULL,
    callsign       TEXT NOT NULL,
    server         TEXT,
    pilot_rating   INTEGER,
    logon_time     TEXT NOT NULL,
    logoff_time    TEXT,
    departure      TEXT,
    arrival        TEXT,
    alternate      TEXT,
    aircraft       TEXT,
    aircraft_short TEXT,
    flight_rules   TEXT,
    route          TEXT,
    planned_alt    INTEGER,
    cruise_tas     INTEGER,
    max_altitude   INTEGER DEFAULT 0,
    max_gs         INTEGER DEFAULT 0,
    dep_time       TEXT,
    arr_time       TEXT
)
"""

_CREATE_POSITIONS = """
CREATE TABLE IF NOT EXISTS positions (
    id          SERIAL PRIMARY KEY,
    flight_id   INTEGER NOT NULL REFERENCES flights(id),
    timestamp   TEXT NOT NULL,
    latitude    DOUBLE PRECISION NOT NULL,
    longitude   DOUBLE PRECISION NOT NULL,
    altitude    INTEGER NOT NULL,
    groundspeed INTEGER NOT NULL,
    heading     INTEGER NOT NULL,
    transponder TEXT,
    qnh_mb      INTEGER,
    UNIQUE(flight_id, timestamp)
)
"""

_CREATE_RUNWAYS = """
CREATE TABLE IF NOT EXISTS runways (
    id           SERIAL PRIMARY KEY,
    airport_icao TEXT NOT NULL,
    le_ident     TEXT,
    he_ident     TEXT,
    length_ft    INTEGER,
    width_ft     INTEGER,
    surface      TEXT,
    lighted      BOOLEAN,
    closed       BOOLEAN,
    le_lat       DOUBLE PRECISION,
    le_lon       DOUBLE PRECISION,
    le_heading   DOUBLE PRECISION,
    he_lat       DOUBLE PRECISION,
    he_lon       DOUBLE PRECISION,
    he_heading   DOUBLE PRECISION
)
"""

_CREATE_INDEXES = [
    "CREATE INDEX IF NOT EXISTS idx_positions_flight ON positions(flight_id)",
    "CREATE INDEX IF NOT EXISTS idx_flights_cid ON flights(cid)",
    "CREATE INDEX IF NOT EXISTS idx_flights_logon ON flights(logon_time DESC)",
    "CREATE INDEX IF NOT EXISTS idx_runways_airport ON runways(airport_icao)",
]

# City / country / IATA columns used by the Plan page's airport search.
# Filled by import_airports.py; added here so queries work before the import.
_ALTER_AIRPORTS = """
ALTER TABLE airports
    ADD COLUMN IF NOT EXISTS municipality      TEXT,
    ADD COLUMN IF NOT EXISTS iso_country       TEXT,
    ADD COLUMN IF NOT EXISTS country           TEXT,
    ADD COLUMN IF NOT EXISTS iata              TEXT,
    ADD COLUMN IF NOT EXISTS scheduled_service BOOLEAN,
    ADD COLUMN IF NOT EXISTS elevation_ft      INTEGER
"""

# Navdata imported from the FAA CIFP (ARINC 424) by import_cifp.py.
# Coordinates are resolved at import time so the router never has to join.
_CREATE_NAV = [
    """CREATE TABLE IF NOT EXISTS nav_meta (
        key   TEXT PRIMARY KEY,
        value TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS nav_airways (
        airway  TEXT NOT NULL,
        seq     INTEGER NOT NULL,
        ident   TEXT NOT NULL,
        region  TEXT NOT NULL,
        lat     DOUBLE PRECISION NOT NULL,
        lon     DOUBLE PRECISION NOT NULL,
        level   TEXT,
        chain_end BOOLEAN NOT NULL DEFAULT FALSE
    )""",
    """CREATE TABLE IF NOT EXISTS nav_procs (
        airport    TEXT NOT NULL,
        kind       TEXT NOT NULL,
        proc       TEXT NOT NULL,
        route_type TEXT NOT NULL,
        transition TEXT NOT NULL,
        seq        INTEGER NOT NULL,
        ident      TEXT NOT NULL,
        region     TEXT NOT NULL,
        lat        DOUBLE PRECISION NOT NULL,
        lon        DOUBLE PRECISION NOT NULL,
        alt_desc   TEXT,
        alt1       INTEGER,
        alt2       INTEGER
    )""",
    "CREATE INDEX IF NOT EXISTS idx_nav_procs_airport ON nav_procs(airport)",
    # Worldwide VOR / NDB / DME from OurAirports (import_airports.py), used to
    # place navaids named in filed routes outside CIFP coverage.
    """CREATE TABLE IF NOT EXISTS nav_points (
        ident   TEXT NOT NULL,
        name    TEXT,
        kind    TEXT,
        lat     DOUBLE PRECISION NOT NULL,
        lon     DOUBLE PRECISION NOT NULL,
        country TEXT
    )""",
    "CREATE INDEX IF NOT EXISTS idx_nav_points_ident ON nav_points(ident)",
    # Exact planned paths (from SimBrief) frozen per flight, so they survive
    # the pilot generating their next OFP. Filed-route parses aren't stored.
    """CREATE TABLE IF NOT EXISTS planned_routes (
        flight_id  INTEGER PRIMARY KEY,
        route      TEXT,
        data       JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )""",
    # Real-world airline callsigns → routes, imported by import_routes.py
    # (VRS standing-data, CC0). One row per leg of each callsign's routing.
    """CREATE TABLE IF NOT EXISTS airlines (
        code TEXT PRIMARY KEY,
        name TEXT,
        icao TEXT,
        iata TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS route_legs (
        callsign TEXT NOT NULL,
        airline  TEXT NOT NULL,
        number   TEXT NOT NULL,
        dep      TEXT NOT NULL,
        arr      TEXT NOT NULL,
        routing  TEXT NOT NULL,
        kind     TEXT NOT NULL DEFAULT 'scheduled'
    )""",
    "CREATE INDEX IF NOT EXISTS idx_route_legs_pair ON route_legs(dep, arr)",
    # Airframe → type, also from VRS standing-data (import_routes.py).
    """CREATE TABLE IF NOT EXISTS aircraft_db (
        icao24 TEXT PRIMARY KEY,
        reg    TEXT,
        type   TEXT
    )""",
    # Recently flown departures from OpenSky (app/opensky.py), cached per
    # origin airport. opensky_usage counts API calls per UTC day for the cap.
    """CREATE TABLE IF NOT EXISTS opensky_fetch (
        airport    TEXT PRIMARY KEY,
        fetched_at TIMESTAMPTZ NOT NULL,
        ok         BOOLEAN NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS opensky_flights (
        origin     TEXT NOT NULL,
        dest       TEXT NOT NULL,
        callsign   TEXT NOT NULL,
        icao24     TEXT,
        first_seen BIGINT NOT NULL
    )""",
    "CREATE INDEX IF NOT EXISTS idx_opensky_flights_pair ON opensky_flights(origin, dest)",
    """CREATE TABLE IF NOT EXISTS opensky_usage (
        day   DATE PRIMARY KEY,
        calls INTEGER NOT NULL DEFAULT 0
    )""",
    "CREATE INDEX IF NOT EXISTS idx_airports_municipality ON airports(LOWER(municipality))",
    "CREATE INDEX IF NOT EXISTS idx_airports_iata ON airports(iata)",
]


async def init_db():
    global _pool
    _pool = await asyncpg.create_pool(DATABASE_URL, min_size=2, max_size=10)
    async with _pool.acquire() as conn:
        await conn.execute(_CREATE_AIRPORTS)
        await conn.execute(_CREATE_FLIGHTS)
        await conn.execute(_CREATE_POSITIONS)
        await conn.execute(_CREATE_RUNWAYS)
        for idx in _CREATE_INDEXES:
            await conn.execute(idx)
        await create_plan_schema(conn)


async def create_plan_schema(conn):
    """Schema for the Plan page; also called by the import scripts."""
    await conn.execute(_ALTER_AIRPORTS)
    for stmt in _CREATE_NAV:
        await conn.execute(stmt)


def get_pool() -> asyncpg.Pool:
    return _pool


def get_db():
    """Return a connection context manager from the pool."""
    return _pool.acquire()

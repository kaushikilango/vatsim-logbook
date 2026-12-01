"""
Refresh the airports table from OurAirports (public domain), adding the
city / country / IATA / scheduled-service columns the Plan page searches on.

Sources:
  https://davidmegginson.github.io/ourairports-data/airports.csv
  https://davidmegginson.github.io/ourairports-data/countries.csv
  https://davidmegginson.github.io/ourairports-data/navaids.csv

Navaids (VOR / NDB / DME, worldwide) replace the nav_points table; the live
tracker uses them to place navaids named in filed routes.

Existing rows are updated in place (keyed on ICAO ident); new open airports
are inserted. Closed airports are skipped.

Usage:
  python import_airports.py
"""

import asyncio
import csv
import io
import urllib.request

import asyncpg
from config import DATABASE_URL
from db import create_plan_schema

BASE = "https://davidmegginson.github.io/ourairports-data"


def fetch_csv(name):
    url = f"{BASE}/{name}"
    print(f"Downloading {url} …")
    with urllib.request.urlopen(url, timeout=60) as r:
        return list(csv.DictReader(io.StringIO(r.read().decode("utf-8"))))


def safe_float(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


async def main():
    countries = {c["code"]: c["name"] for c in fetch_csv("countries.csv")}
    rows = fetch_csv("airports.csv")
    print(f"  {len(rows):,} airport records")

    records = []
    for r in rows:
        if r["type"] == "closed" or not r["ident"]:
            continue
        lat, lon = safe_float(r["latitude_deg"]), safe_float(r["longitude_deg"])
        if lat is None or lon is None:
            continue
        records.append((
            r["ident"].upper(), r["name"], lat, lon, r["type"],
            r["municipality"] or None,
            r["iso_country"] or None,
            countries.get(r["iso_country"]),
            (r["iata_code"] or "").upper() or None,
            r["scheduled_service"] == "yes",
            int(safe_float(r["elevation_ft"]) or 0),
        ))
    print(f"  {len(records):,} open airports")

    conn = await asyncpg.connect(DATABASE_URL)
    try:
        await create_plan_schema(conn)
        async with conn.transaction():
            await conn.execute("""
                CREATE TEMP TABLE airports_in (
                    icao TEXT, name TEXT, latitude DOUBLE PRECISION,
                    longitude DOUBLE PRECISION, type TEXT, municipality TEXT,
                    iso_country TEXT, country TEXT, iata TEXT,
                    scheduled_service BOOLEAN, elevation_ft INTEGER
                ) ON COMMIT DROP""")
            await conn.copy_records_to_table("airports_in", records=records)
            result = await conn.execute("""
                INSERT INTO airports (icao, name, latitude, longitude, type,
                                      municipality, iso_country, country, iata,
                                      scheduled_service, elevation_ft)
                SELECT DISTINCT ON (icao) * FROM airports_in
                ON CONFLICT (icao) DO UPDATE SET
                    name = EXCLUDED.name,
                    latitude = EXCLUDED.latitude,
                    longitude = EXCLUDED.longitude,
                    type = EXCLUDED.type,
                    municipality = EXCLUDED.municipality,
                    iso_country = EXCLUDED.iso_country,
                    country = EXCLUDED.country,
                    iata = EXCLUDED.iata,
                    scheduled_service = EXCLUDED.scheduled_service,
                    elevation_ft = EXCLUDED.elevation_ft""")
        print(f"  {result}")
        navaids = []
        for r in fetch_csv("navaids.csv"):
            lat, lon = safe_float(r["latitude_deg"]), safe_float(r["longitude_deg"])
            if r["ident"] and lat is not None and lon is not None:
                navaids.append((r["ident"].upper(), r["name"] or None, r["type"] or None,
                                lat, lon, r["iso_country"] or None))
        async with conn.transaction():
            await conn.execute("TRUNCATE nav_points")
            await conn.copy_records_to_table(
                "nav_points", records=navaids,
                columns=["ident", "name", "kind", "lat", "lon", "country"])
        print(f"  {len(navaids):,} navaids")
        n = await conn.fetchval("SELECT COUNT(*) FROM airports WHERE municipality IS NOT NULL")
        print(f"Done — {n:,} airports have a city")
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())

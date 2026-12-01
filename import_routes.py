"""
Load real-world airline callsigns and their routes, so the Plan page can
suggest flight numbers for any airport pair.

Source: VRS standing-data (CC0), community-maintained from ADS-B sightings.
  https://github.com/vradarserver/standing-data

Also loads the airframe table (icao24 → registration, type) used to label
OpenSky sightings with an aircraft type: VRS airframes first (curated), then
the latest OpenSky aircraft database snapshot fills the gaps (~500k typed).
  https://s3.opensky-network.org/data-samples/metadata/

Each callsign's routing (e.g. "WSSS-EDDF-KJFK") is split into legs; a
callsign is suggested for every leg it flies. Flight numbers matching an
airline's positioning / charter patterns are tagged so the UI can hide them.

The tables are replaced wholesale on each run.

Usage:
  python import_routes.py
"""

import asyncio
import csv
import io
import re
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

import asyncpg
from config import DATABASE_URL
from db import create_plan_schema

ZIP_URL = "https://github.com/vradarserver/standing-data/archive/refs/heads/main.zip"
OSKY_BUCKET = "https://s3.opensky-network.org/data-samples"
OSKY_PREFIX = "metadata/aircraft-database-complete-"


def read_csv(zf, name):
    text = zf.read(name).decode("utf-8-sig")
    return list(csv.DictReader(io.StringIO(text)))


def opensky_aircraft():
    """Yield (icao24, reg, typecode) from the newest OpenSky aircraft DB snapshot."""
    with urllib.request.urlopen(f"{OSKY_BUCKET}?list-type=2&prefix={OSKY_PREFIX}", timeout=60) as r:
        root = ET.fromstring(r.read())
    keys = sorted(el.text for el in root.iter() if el.tag.endswith("}Key") and el.text.endswith(".csv"))
    if not keys:
        raise RuntimeError("no OpenSky aircraft database snapshot found")
    url = f"{OSKY_BUCKET}/{keys[-1]}"   # names end in YYYY-MM, so the last is newest
    print(f"Downloading {url} …")
    with urllib.request.urlopen(url, timeout=600) as r:
        rows = csv.reader(io.TextIOWrapper(r, encoding="utf-8", errors="replace", newline=""),
                          quotechar="'")
        header = next(rows)
        i_icao, i_reg, i_type = (header.index(c) for c in ("icao24", "registration", "typecode"))
        for row in rows:
            if len(row) != len(header):
                continue
            icao24, typ = row[i_icao].strip().lower(), row[i_type].strip().upper()
            if icao24 and typ:
                yield icao24, row[i_reg].strip() or None, typ


def compile_pattern(p):
    if not p:
        return None
    try:
        return re.compile(p)
    except re.error:
        return None


async def main():
    print(f"Downloading {ZIP_URL} …")
    with urllib.request.urlopen(ZIP_URL, timeout=120) as r:
        zf = zipfile.ZipFile(io.BytesIO(r.read()))

    names = zf.namelist()
    airline_csv = next(n for n in names if n.endswith("airlines/schema-01/airlines.csv"))
    route_csvs = [n for n in names if "/routes/schema-01/" in n and n.endswith(".csv")]

    airlines, patterns = {}, {}
    for a in read_csv(zf, airline_csv):
        code = a["Code"].strip()
        if not code:
            continue
        airlines[code] = ((code, a["Name"].strip() or None,
                         a["ICAO"].strip() or None, a["IATA"].strip() or None))
        patterns[code] = (compile_pattern(a["PositioningFlightPattern"]),
                          compile_pattern(a["CharterFlightPattern"]))
    print(f"  {len(airlines):,} airlines")

    legs, n_routes = [], 0
    for name in route_csvs:
        for r in read_csv(zf, name):
            cs, code, number = r["Callsign"].strip(), r["AirlineCode"].strip(), r["Number"].strip()
            airports = [x for x in r["AirportCodes"].strip().split("-") if x]
            if not cs or len(airports) < 2:
                continue
            n_routes += 1
            pos, charter = patterns.get(code, (None, None))
            digits = re.sub(r"\D+$", "", number)  # patterns match the numeric part
            kind = ("positioning" if pos and pos.search(digits)
                    else "charter" if charter and charter.search(digits)
                    else "scheduled")
            routing = "-".join(airports)
            for dep, arr in zip(airports, airports[1:]):
                if dep != arr:
                    legs.append((cs, code, number, dep, arr, routing, kind))
    print(f"  {n_routes:,} callsign routes → {len(legs):,} legs")

    aircraft = {}
    for name in (n for n in names if "/aircraft/schema-01/" in n and n.endswith(".csv")):
        for a in read_csv(zf, name):
            icao24 = a["ICAO"].strip().lower()   # OpenSky reports icao24 in lower case
            if icao24:
                aircraft[icao24] = (icao24, a["Registration"].strip() or None,
                                    a["ModelICAO"].strip() or None)
    n_vrs = len(aircraft)
    try:
        for icao24, reg, typ in opensky_aircraft():
            if icao24 not in aircraft or not aircraft[icao24][2]:
                aircraft[icao24] = (icao24, reg or (aircraft.get(icao24) or (None, None))[1], typ)
    except Exception as e:   # optional source: keep the VRS airframes if it fails
        print(f"  OpenSky aircraft database skipped: {e}")
    print(f"  {len(aircraft):,} airframes ({n_vrs:,} VRS, {len(aircraft) - n_vrs:,} added from OpenSky)")

    conn = await asyncpg.connect(DATABASE_URL)
    try:
        await create_plan_schema(conn)
        async with conn.transaction():
            await conn.execute("TRUNCATE airlines, route_legs, aircraft_db")
            await conn.copy_records_to_table("airlines", records=list(airlines.values()),
                                             columns=["code", "name", "icao", "iata"])
            await conn.copy_records_to_table(
                "route_legs", records=legs,
                columns=["callsign", "airline", "number", "dep", "arr", "routing", "kind"])
            await conn.copy_records_to_table("aircraft_db", records=list(aircraft.values()),
                                             columns=["icao24", "reg", "type"])
        await conn.execute("ANALYZE route_legs")
        await conn.execute("ANALYZE aircraft_db")
        print("Done")
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())

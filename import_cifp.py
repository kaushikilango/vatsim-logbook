"""
Import current-AIRAC navdata from the FAA Coded Instrument Flight Procedures
(CIFP) file — public domain, ARINC 424 format, US airspace only.

Source: https://aeronav.faa.gov/Upload_313-d/cifp/  (CIFP_YYMMDD.zip, one per
28-day AIRAC cycle; the newest cycle already in effect is picked).

What gets imported (coordinates resolved, so the router never joins):
  nav_airways — every airway fix in sequence (J, Q, V, T, …)
  nav_procs   — SID and STAR legs that terminate at a named fix
  nav_meta    — AIRAC cycle and effective date

Usage:
  python import_cifp.py               # download newest effective cycle
  python import_cifp.py FAACIFP18     # import an already-extracted file
Run it again each AIRAC cycle (every 28 days) to stay current.
"""

import asyncio
import io
import re
import sys
import urllib.request
import zipfile
from datetime import date

import asyncpg
from config import DATABASE_URL
from db import create_plan_schema

INDEX_URL = "https://aeronav.faa.gov/Upload_313-d/cifp/"

def parse_lat(s):
    s = s.strip()
    if len(s) != 9 or s[0] not in "NS":
        return None
    v = int(s[1:3]) + int(s[3:5]) / 60 + int(s[5:9]) / 360000
    return -v if s[0] == "S" else v


def parse_lon(s):
    s = s.strip()
    if len(s) != 10 or s[0] not in "EW":
        return None
    v = int(s[1:4]) + int(s[4:6]) / 60 + int(s[6:10]) / 360000
    return -v if s[0] == "W" else v


def parse_alt(s):
    s = s.strip()
    if not s:
        return None
    if s.startswith("FL"):
        return int(s[2:]) * 100 if s[2:].isdigit() else None
    return int(s) if s.isdigit() else None


def latest_cycle_url():
    with urllib.request.urlopen(INDEX_URL, timeout=30) as r:
        html = r.read().decode("utf-8", "replace")
    today = date.today()
    best = None
    for stamp in set(re.findall(r"CIFP_(\d{6})\.zip", html)):
        eff = date(2000 + int(stamp[:2]), int(stamp[2:4]), int(stamp[4:6]))
        if eff <= today and (best is None or eff > best[0]):
            best = (eff, stamp)
    if not best:
        raise SystemExit("No effective CIFP cycle found on " + INDEX_URL)
    return best[0], f"{INDEX_URL}CIFP_{best[1]}.zip"


def load_lines():
    if len(sys.argv) > 1:
        with open(sys.argv[1], encoding="latin-1") as f:
            return f.read().splitlines(), None
    eff, url = latest_cycle_url()
    print(f"Downloading {url} …")
    with urllib.request.urlopen(url, timeout=300) as r:
        z = zipfile.ZipFile(io.BytesIO(r.read()))
    name = next(n for n in z.namelist() if n.upper().startswith("FAACIFP"))
    return z.read(name).decode("latin-1").splitlines(), eff


def parse(lines):
    cycle = None
    enroute = {}    # (ident, region, section) -> (lat, lon)
    terminal = {}   # (airport, ident, section) -> (lat, lon)
    airways, procs = [], []

    for l in lines:
        if l.startswith("HDR01"):
            m = re.search(r"(\d{4})\s+\d\d-[A-Z]{3}-\d{4}", l)
            cycle = m.group(1) if m else None
        if not l.startswith("S") or len(l) < 100:
            continue
        sec = l[4:6]
        if sec == "EA" and l[21] in "01":
            lat, lon = parse_lat(l[32:41]), parse_lon(l[41:51])
            if lat is not None:
                enroute[(l[13:18].strip(), l[19:21], "EA")] = (lat, lon)
        elif sec in ("D ", "DB") and l[21] in "01":
            lat, lon = parse_lat(l[32:41]), parse_lon(l[41:51])
            if lat is None:   # DME-only navaid: use the DME position
                lat, lon = parse_lat(l[55:64]), parse_lon(l[64:74])
            if lat is not None:
                enroute[(l[13:17].strip(), l[19:21], sec)] = (lat, lon)
        elif sec[0] == "P" and l[12] in "CGN" and l[21] in "01":
            lat, lon = parse_lat(l[32:41]), parse_lon(l[41:51])
            if lat is not None:
                ident = l[13:18].strip() if l[12] != "N" else l[13:17].strip()
                terminal[(l[6:10].strip(), ident, "P" + l[12])] = (lat, lon)

    def resolve(airport, ident, region, section):
        if section in ("PC", "PG", "PN"):
            return terminal.get((airport, ident, section))
        return enroute.get((ident, region, section))

    for l in lines:
        if not l.startswith("S") or len(l) < 100:
            continue
        if l[4:6] == "ER" and l[38] in "01":
            ident = l[29:34].strip()
            pos = resolve(None, ident, l[34:36], l[36:38])
            if pos:
                airways.append((
                    l[13:18].strip(), int(l[25:29]), ident, l[34:36],
                    pos[0], pos[1], l[45].strip() or None, l[40] == "E",
                ))
        elif l[4] == "P" and l[12] in "DE" and l[38] in "01":
            ident = l[29:34].strip()
            if not ident:
                continue  # vector / heading legs have no fix
            airport = l[6:10].strip()
            pos = resolve(airport, ident, l[34:36], l[36:38])
            if not pos:
                continue
            procs.append((
                airport, "SID" if l[12] == "D" else "STAR",
                l[13:19].strip(), l[19], l[20:25].strip(), int(l[26:29]),
                ident, l[34:36], pos[0], pos[1],
                l[82].strip() or None, parse_alt(l[84:89]), parse_alt(l[89:94]),
            ))
    return cycle, airways, procs


async def main():
    lines, eff = load_lines()
    cycle, airways, procs = parse(lines)
    print(f"  AIRAC {cycle}: {len(airways):,} airway fixes, {len(procs):,} SID/STAR legs")
    if not airways:
        raise SystemExit("Parsed no airways — refusing to wipe existing navdata")

    conn = await asyncpg.connect(DATABASE_URL)
    try:
        await create_plan_schema(conn)
        async with conn.transaction():
            await conn.execute("TRUNCATE nav_airways, nav_procs, nav_meta")
            await conn.copy_records_to_table(
                "nav_airways", records=airways,
                columns=["airway", "seq", "ident", "region", "lat", "lon", "level", "chain_end"])
            await conn.copy_records_to_table(
                "nav_procs", records=procs,
                columns=["airport", "kind", "proc", "route_type", "transition", "seq",
                         "ident", "region", "lat", "lon", "alt_desc", "alt1", "alt2"])
            await conn.executemany(
                "INSERT INTO nav_meta (key, value) VALUES ($1, $2)",
                [("cycle", cycle or ""), ("effective", eff.isoformat() if eff else ""),
                 ("source", "FAA CIFP")])
        print("Done")
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())

"""
Airway router over FAA CIFP navdata (see import_cifp.py).

The airway network is loaded once into memory (~20k fixes). A route is:

    origin ─SID→ exit fix ═airways═▶ STAR entry fix ─STAR→ destination

found with A* over (fix, airway) states, so that changing airway costs a small
penalty and routes stay readable. SID exits and STAR entries that aren't on an
airway are joined to the network by a short DCT leg. Airports without
procedures connect DCT to nearby airway fixes instead.
"""

import heapq
import math
from collections import defaultdict

R_NM = 3440.065
AIRWAY_CHANGE_PENALTY = 8      # nm — discourages zig-zagging between airways
DCT_FACTOR = 1.2               # DCT joins cost a bit more than their length
DCT_PENALTY = 10
JOIN_RADIUS = 50               # nm — how far a SID/STAR may be from the network
AIRPORT_JOIN_RADIUS = 80       # nm — airports with no SID/STAR

# ARINC 424 route types for each part of a procedure.
SID_COMMON, SID_ENROUTE, SID_RUNWAY = set("25MV"), set("36T"), set("14FS")
STAR_COMMON, STAR_ENROUTE, STAR_RUNWAY = set("258M"), set("147"), set("369F")


def gc_nm(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R_NM * math.asin(min(1, math.sqrt(a)))


def bearing(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def path_nm(points):
    return sum(gc_nm(a[0], a[1], b[0], b[1]) for a, b in zip(points, points[1:]))


class NavGraph:
    def __init__(self, airway_rows, meta):
        self.meta = meta
        self.nodes = {}                    # key -> (ident, lat, lon)
        self.adj = defaultdict(list)       # key -> [(key, airway, nm, level)]
        self.grid = defaultdict(list)      # (int lat, int lon) -> [key]

        by_airway = defaultdict(list)
        for r in airway_rows:
            by_airway[r["airway"]].append(r)
        for airway, rows in by_airway.items():
            rows.sort(key=lambda r: r["seq"])
            for r in rows:
                key = f"{r['ident']}|{r['region']}"
                if key not in self.nodes:
                    self.nodes[key] = (r["ident"], r["lat"], r["lon"])
                    self.grid[(math.floor(r["lat"]), math.floor(r["lon"]))].append(key)
            for a, b in zip(rows, rows[1:]):
                if a["chain_end"]:
                    continue
                ka, kb = f"{a['ident']}|{a['region']}", f"{b['ident']}|{b['region']}"
                d = gc_nm(a["lat"], a["lon"], b["lat"], b["lon"])
                self.adj[ka].append((kb, airway, d, a["level"]))
                self.adj[kb].append((ka, airway, d, a["level"]))

    def near(self, lat, lon, radius_nm):
        """Airway fixes within radius_nm, as [(key, nm)]."""
        dlat = math.ceil(radius_nm / 60)
        dlon = math.ceil(radius_nm / (60 * max(0.1, math.cos(math.radians(lat)))))
        out = []
        for i in range(math.floor(lat) - dlat, math.floor(lat) + dlat + 1):
            for j in range(math.floor(lon) - dlon, math.floor(lon) + dlon + 1):
                for k in self.grid.get((i, j), ()):
                    _, la, lo = self.nodes[k]
                    d = gc_nm(lat, lon, la, lo)
                    if d <= radius_nm:
                        out.append((k, d))
        return out


def _legs(rows):
    return [dict(ident=r["ident"], key=f"{r['ident']}|{r['region']}", lat=r["lat"],
                 lon=r["lon"], alt_desc=r["alt_desc"], alt1=r["alt1"], alt2=r["alt2"])
            for r in sorted(rows, key=lambda r: r["seq"])]


def _join(a, b):
    """Concatenate leg lists, dropping the duplicated joint fix."""
    if a and b and a[-1]["ident"] == b[0]["ident"]:
        return a + b[1:]
    return a + b


def _dedupe(legs):
    out = []
    for leg in legs:
        if not out or out[-1]["ident"] != leg["ident"]:
            out.append(leg)
    return out


def procedure_options(rows, kind):
    """Each way of flying each SID/STAR, as dicts with name, trans and legs.

    SID:  common route + one enroute transition (exit = last fix).
    STAR: one enroute transition + common route (entry = first fix).
    Runway transitions are only used when a procedure has nothing else.
    """
    common_t, enroute_t, runway_t = ((SID_COMMON, SID_ENROUTE, SID_RUNWAY) if kind == "SID"
                                     else (STAR_COMMON, STAR_ENROUTE, STAR_RUNWAY))
    procs = defaultdict(lambda: defaultdict(list))
    for r in rows:
        procs[r["proc"]][(r["route_type"], r["transition"])].append(r)

    options = []
    for name, parts in procs.items():
        common, enroute, runway = [], {}, {}
        for (rt, trans), prow in parts.items():
            legs = _dedupe(_legs(prow))
            if rt in common_t:
                common = legs if len(legs) > len(common) else common
            elif rt in enroute_t:
                enroute[trans] = legs
            elif rt in runway_t:
                runway[trans] = legs
        if enroute:
            for trans, legs in enroute.items():
                full = _join(common, legs) if kind == "SID" else _join(legs, common)
                options.append(dict(name=name, trans=trans, legs=full))
        elif common:
            options.append(dict(name=name, trans=None, legs=common))
        elif runway:
            legs = max(runway.values(), key=len)
            options.append(dict(name=name, trans=None, legs=legs))
    return [o for o in options if o["legs"]]


def find_route(graph, orig, dest, sid_rows, star_rows, high):
    """Best airway route between two airports, or None if unreachable.

    orig/dest: dicts with icao, lat, lon. high: use high-level airways
    (jets above FL180) instead of low-level ones.
    """
    want = "H" if high else "L"
    sids = procedure_options(sid_rows, "SID")
    stars = procedure_options(star_rows, "STAR")

    # Goal: airway fix -> (extra cost to destination, star option, dct join?)
    goal = {}

    def add_goal(key, cost, star, dct):
        if key not in goal or cost < goal[key][0]:
            goal[key] = (cost, star, dct)

    for st in stars:
        entry = st["legs"][0]
        tail = path_nm([(l["lat"], l["lon"]) for l in st["legs"]] + [(dest["lat"], dest["lon"])])
        if entry["key"] in graph.nodes:
            add_goal(entry["key"], tail, st, False)
        for k, d in graph.near(entry["lat"], entry["lon"], JOIN_RADIUS):
            add_goal(k, tail + d * DCT_FACTOR + DCT_PENALTY, st, True)
    if not goal:
        for k, d in graph.near(dest["lat"], dest["lon"], AIRPORT_JOIN_RADIUS):
            add_goal(k, d * DCT_FACTOR + DCT_PENALTY, None, True)
    if not goal:
        return None

    def h(key):
        _, la, lo = graph.nodes[key]
        return max(0.0, gc_nm(la, lo, dest["lat"], dest["lon"]) - 30)

    # State = (fix key, airway we arrived on). Parent pointers rebuild the path.
    best = {}
    parent = {}
    heap = []
    tie = 0

    def push(g, key, airway, prev, start):
        nonlocal tie
        state = (key, airway)
        if state in best and best[state] <= g:
            return
        best[state] = g
        parent[state] = (prev, start)
        tie += 1
        heapq.heappush(heap, (g + h(key), tie, g, key, airway))

    for sid in sids:
        exit_ = sid["legs"][-1]
        head = path_nm([(orig["lat"], orig["lon"])] + [(l["lat"], l["lon"]) for l in sid["legs"]])
        if exit_["key"] in graph.nodes:
            push(head, exit_["key"], None, None, (sid, False))
        for k, d in graph.near(exit_["lat"], exit_["lon"], JOIN_RADIUS):
            push(head + d * DCT_FACTOR + DCT_PENALTY, k, None, None, (sid, True))
    if not heap:
        for k, d in graph.near(orig["lat"], orig["lon"], AIRPORT_JOIN_RADIUS):
            push(d * DCT_FACTOR + DCT_PENALTY, k, None, None, (None, True))
    if not heap:
        return None

    DONE = ("__DEST__", None)
    while heap:
        _, _, g, key, airway = heapq.heappop(heap)
        state = (key, airway)
        if state == DONE:
            break
        if best.get(state, math.inf) < g:
            continue
        if key in goal:
            cost = g + goal[key][0]
            if DONE not in best or cost < best[DONE]:
                best[DONE] = cost
                parent[DONE] = (state, None)
                tie += 1
                heapq.heappush(heap, (cost, tie, cost, *DONE))
        for nb, aw, d, level in graph.adj[key]:
            if level and level != want:
                continue
            ng = g + d + (AIRWAY_CHANGE_PENALTY if airway and aw != airway else 0)
            push(ng, nb, aw, state, None)
    else:
        return None
    if DONE not in best:
        return None

    # Rebuild: airway path from the state chain, then SID/STAR either side.
    last_state = parent[DONE][0]
    chain, s = [], last_state
    while s is not None:
        chain.append(s)
        prev, start = parent[s]
        if prev is None:
            sid, sid_dct = start
        s = prev
    chain.reverse()
    _, star, star_dct = goal[last_state[0]]

    legs = [dict(ident=orig["icao"], lat=orig["lat"], lon=orig["lon"], via=None, kind="apt")]
    if sid:
        for l in sid["legs"]:
            legs.append(dict(l, via=sid["name"], kind="sid"))
    for i, (key, aw) in enumerate(chain):
        ident, la, lo = graph.nodes[key]
        via = aw if aw else "DCT"
        legs.append(dict(ident=ident, lat=la, lon=lo, via=via, kind="awy" if aw else "dct"))
    if star:
        for j, l in enumerate(star["legs"]):
            legs.append(dict(l, via="DCT" if j == 0 and star_dct else star["name"],
                             kind="dct" if j == 0 and star_dct else "star"))
    legs.append(dict(ident=dest["icao"], lat=dest["lat"], lon=dest["lon"], via="DCT", kind="apt"))
    legs = _dedupe(legs)
    for l in legs:
        l.pop("key", None)

    return dict(legs=legs, sid=sid, star=star, route=route_string(legs, sid, star))


def route_string(legs, sid, star):
    """FAA/ICAO-style route: SID EXIT AWY FIX AWY FIX ENTRY STAR."""
    tokens = []
    enroute = [l for l in legs[1:-1] if l["kind"] not in ("sid", "star")]
    if sid:
        tokens.append(sid["name"])
        if sid["trans"]:
            tokens.append(sid["legs"][-1]["ident"])
    i = 0
    while i < len(enroute):
        leg = enroute[i]
        if leg["kind"] == "awy":
            j = i
            while j + 1 < len(enroute) and enroute[j + 1]["via"] == leg["via"]:
                j += 1
            tokens += [leg["via"], enroute[j]["ident"]]
            i = j + 1
        else:
            tokens.append(leg["ident"])
            i += 1
    if star:
        entry = star["legs"][0]["ident"]
        if not tokens or tokens[-1] != entry:
            tokens.append(entry)
        tokens.append(star["name"])
    out = []
    for t in tokens:   # SID exit == first airway fix etc.
        if not out or out[-1] != t:
            out.append(t)
    return " ".join(out) or "DCT"

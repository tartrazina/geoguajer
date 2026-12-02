"""Genera pois.json: lugares conocidos de Santiago (OpenStreetMap) con la imagen 360° de
Mapillary más cercana a cada uno.

Cada lugar queda clasificado según la distancia entre la imagen y el lugar (medida contra
la forma real del lugar, no contra su centro):
  - "justo": a menos de JUSTO_M metros, o dentro del lugar (parque, plaza, campus…)
  - "cerca": entre JUSTO_M y CERCA_M metros
Los que no tienen ninguna imagen 360° a menos de CERCA_M metros se descartan.

Requiere comunas.geojson (scripts/build_comunas.py) y el token en config.js.
Uso:  pip install shapely mapbox-vector-tile
      python scripts/build_pois.py
"""
import json, math, re, time, urllib.parse, urllib.request
from pathlib import Path

import mapbox_vector_tile
from shapely import STRtree
from shapely.geometry import LineString, Point, Polygon, shape
from shapely.ops import nearest_points, polygonize, transform, unary_union

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "scripts" / ".cache"
Z = 14
JUSTO_M = 30
CERCA_M = 150
BBOX = "-33.65,-70.82,-33.33,-70.48"  # sur,oeste,norte,este
MIRRORS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]

# clave: (nombre para mostrar, filtro Overpass). Las categorías muy amplias se limitan
# a lugares con artículo en Wikidata, que suelen ser los más conocidos.
CATEGORIAS = {
    "metro": ("Estaciones de Metro", '["railway"="station"]["station"="subway"]'),
    "mall": ("Malls", '["shop"="mall"]'),
    "estadio": ("Estadios", '["leisure"="stadium"]'),
    "universidad": ("Universidades", '["amenity"="university"]'),
    "museo": ("Museos", '["tourism"="museum"]'),
    "plaza": ("Plazas", '["place"="square"]'),
    "parque": ("Parques", '["leisure"="park"]["wikidata"]'),
    "monumento": ("Monumentos e históricos", '["historic"]["wikidata"]'),
    "iglesia": ("Iglesias", '["amenity"="place_of_worship"]["wikidata"]'),
    "hospital": ("Hospitales", '["amenity"="hospital"]'),
    "atraccion": ("Atracciones turísticas", '["tourism"="attraction"]["wikidata"]'),
}

# Proyección local a metros (suficiente para distancias cortas en Santiago)
LAT0, LNG0 = -33.45, -70.65
KX, KY = 111320 * math.cos(math.radians(LAT0)), 110540
to_m = lambda g: transform(lambda x, y: ((x - LNG0) * KX, (y - LAT0) * KY), g)


def token():
    return re.search(r"MLY\|[^'\"]+", (ROOT / "config.js").read_text(encoding="utf-8")).group(0)


def overpass(key, filt):
    f = CACHE / f"osm_{key}.json"
    if f.exists():
        return json.loads(f.read_text(encoding="utf-8"))["elements"]
    q = f"[out:json][timeout:180][bbox:{BBOX}];nwr{filt};out geom;"
    for _ in range(3):
        for url in MIRRORS:
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": q}).encode(),
                                             headers={"User-Agent": "pois-fetch/1.0"})
                body = urllib.request.urlopen(req, timeout=240).read()
                elements = json.loads(body)["elements"]
                f.write_bytes(body)
                return elements
            except Exception as e:
                print(f"    {url}: {e}")
        time.sleep(15)
    raise SystemExit(f"No pude descargar la categoría {key} desde Overpass; reintenta más tarde.")


def geometry(el):
    if el["type"] == "node":
        return Point(el["lon"], el["lat"])
    if el["type"] == "way":
        pts = [(p["lon"], p["lat"]) for p in el.get("geometry", [])]
        if len(pts) >= 4 and pts[0] == pts[-1]:
            return Polygon(pts)
        return LineString(pts) if len(pts) >= 2 else None
    lines = [LineString([(p["lon"], p["lat"]) for p in m["geometry"]])
             for m in el.get("members", []) if m["type"] == "way" and len(m.get("geometry", [])) >= 2]
    polys = list(polygonize(unary_union(lines))) if lines else []
    if polys:
        return unary_union(polys)
    nodes = [Point(m["lon"], m["lat"]) for m in el.get("members", []) if m["type"] == "node" and "lon" in m]
    return unary_union(lines + nodes) if lines or nodes else None


def tile_of(lat, lng):
    n = 2 ** Z
    return (int((lng + 180) / 360 * n),
            int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n))


_tiles = {}
def tile_panos(x, y, tok):
    """Imágenes 360° de un tile de cobertura: (lista, STRtree en metros)."""
    if (x, y) in _tiles:
        return _tiles[(x, y)]
    fj = CACHE / f"{Z}_{x}_{y}.panos.json"
    if fj.exists():
        panos = [tuple(p) for p in json.loads(fj.read_text())]
        tree = STRtree([Point((lng - LNG0) * KX, (lat - LAT0) * KY) for _, lat, lng in panos]) if panos else None
        _tiles[(x, y)] = (panos, tree)
        return _tiles[(x, y)]
    f = CACHE / f"{Z}_{x}_{y}.mvt"
    if not f.exists():
        print(f"    descargando tile {x},{y}…")
        url = f"https://tiles.mapillary.com/maps/vtp/mly1_public/2/{Z}/{x}/{y}?access_token={tok}"
        f.write_bytes(urllib.request.urlopen(url, timeout=180).read())
    layer = mapbox_vector_tile.decode(f.read_bytes(), default_options={"y_coord_down": True}).get("image")
    panos = []
    if layer:
        n, ext = 2 ** Z, layer["extent"]
        for feat in layer["features"]:
            p = feat["properties"]
            if not p.get("is_pano"):
                continue
            px, py = feat["geometry"]["coordinates"]
            lng = (x + px / ext) / n * 360 - 180
            lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + py / ext) / n))))
            panos.append((str(p["id"]), round(lat, 7), round(lng, 7)))
    fj.write_text(json.dumps(panos))
    tree = STRtree([Point((lng - LNG0) * KX, (lat - LAT0) * KY) for _, lat, lng in panos]) if panos else None
    _tiles[(x, y)] = (panos, tree)
    return _tiles[(x, y)]


def nearest_pano(geom, tok):
    minx, miny, maxx, maxy = geom.bounds
    d = 0.002  # ~200 m de margen
    x0, y0 = tile_of(maxy + d, minx - d)
    x1, y1 = tile_of(miny - d, maxx + d)
    gm = to_m(geom)
    best = None
    for tx in range(x0, x1 + 1):
        for ty in range(y0, y1 + 1):
            panos, tree = tile_panos(tx, ty, tok)
            if tree is None:
                continue
            idx, dist = tree.query_nearest(gm, max_distance=CERCA_M, return_distance=True, all_matches=False)
            for i, dd in zip(idx, dist):
                if best is None or dd < best[0]:
                    best = (float(dd), panos[i])
    if best is None:
        return None
    dist, (pid, lat, lng) = best
    pm = Point((lng - LNG0) * KX, (lat - LAT0) * KY)
    # hacia dónde mirar: al borde más cercano del lugar, o a su centro si estás dentro
    target = gm.centroid if dist < 1 else nearest_points(pm, gm)[1]
    heading = math.degrees(math.atan2(target.x - pm.x, target.y - pm.y)) % 360
    return dist, pid, lat, lng, heading


def add_fama(pois):
    """fama = en cuántas Wikipedias (idiomas) tiene artículo el lugar, según Wikidata.

    Solo cuenta si el ítem de Wikidata tiene coordenadas cerca del lugar: en OSM a veces
    enlazan un parque a la persona o cosa que le da el nombre (p. ej. "Saturno V").
    """
    f = CACHE / "wikidata_v2.json"
    known = json.loads(f.read_text()) if f.exists() else {}
    ids = sorted({p["wikidata"] for p in pois if p["wikidata"] and p["wikidata"] not in known})
    print(f"Consultando fama en Wikidata ({len(ids)} lugares)…")
    for i in range(0, len(ids), 50):
        batch = ids[i:i + 50]
        url = ("https://www.wikidata.org/w/api.php?action=wbgetentities&props=sitelinks|claims&format=json&ids="
               + "|".join(batch))
        req = urllib.request.Request(url, headers={"User-Agent": "santiago-geo-game/0.1 (proyecto personal)"})
        data = json.load(urllib.request.urlopen(req, timeout=60))
        for qid in batch:
            ent = data.get("entities", {}).get(qid, {})
            links = ent.get("sitelinks", {})
            n = sum(1 for k in links if k.endswith("wiki") and k not in ("commonswiki", "specieswiki"))
            coord = None
            for c in ent.get("claims", {}).get("P625", []):
                v = c.get("mainsnak", {}).get("datavalue", {}).get("value")
                if v:
                    coord = [v["latitude"], v["longitude"]]
                    break
            known[qid] = {"n": n, "coord": coord}
    f.write_text(json.dumps(known))
    for p in pois:
        k = known.get(p["wikidata"]) if p["wikidata"] else None
        ok = k and k["coord"] and km_between(k["coord"], p["poi"]) < 2
        p["fama"] = k["n"] if ok else 0
        del p["wikidata"]


def km_between(a, b):
    r = math.pi / 180
    h = math.sin((b[0] - a[0]) * r / 2) ** 2 + math.cos(a[0] * r) * math.cos(b[0] * r) * math.sin((b[1] - a[1]) * r / 2) ** 2
    return 12742 * math.asin(math.sqrt(h))


def main():
    tok = token()
    CACHE.mkdir(parents=True, exist_ok=True)
    comunas = [(f["properties"]["name"], shape(f["geometry"]))
               for f in json.loads((ROOT / "comunas.geojson").read_text(encoding="utf-8"))["features"]]

    pois, seen_all = [], set()
    for key, (label, filt) in CATEGORIAS.items():
        print(f"{label}")
        seen, stats = set(), {"justo": 0, "cerca": 0, "sin": 0}
        for el in overpass(key, filt):
            tags = el.get("tags", {})
            name = tags.get("name")
            if not name or name in seen or name in seen_all:
                continue
            geom = geometry(el)
            if geom is None or geom.is_empty:
                continue
            rep = geom.representative_point()
            comuna = next((n for n, s in comunas if s.contains(rep)), None)
            if comuna is None:
                continue
            seen.add(name)
            found = nearest_pano(geom, tok)
            if found is None:
                stats["sin"] += 1
                continue
            dist, pid, lat, lng, heading = found
            nivel = "justo" if dist <= JUSTO_M else "cerca"
            stats[nivel] += 1
            pois.append({
                "name": name, "cat": key, "comuna": comuna, "nivel": nivel, "dist": round(dist),
                "id": pid, "lat": round(lat, 6), "lng": round(lng, 6), "heading": round(heading),
                "poi": [round(rep.y, 6), round(rep.x, 6)],
                "wikidata": tags.get("wikidata"), "fama": 0,
            })
        seen_all |= seen
        print(f"  justo ahí: {stats['justo']}  cerca: {stats['cerca']}  sin 360° cerca: {stats['sin']}")

    add_fama(pois)
    out = {"categorias": {k: v[0] for k, v in CATEGORIAS.items()}, "pois": pois}
    (ROOT / "pois.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"\n{len(pois)} lugares → pois.json")


if __name__ == "__main__":
    main()

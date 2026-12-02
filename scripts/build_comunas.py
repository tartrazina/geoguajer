"""Genera comunas.geojson con los límites de las comunas del Gran Santiago (OpenStreetMap).

Recorta cada comuna a la zona urbana aproximada, para que el juego no busque
imágenes en la cordillera, y simplifica los bordes para que el archivo pese poco.
Guarda también las comunas vecinas de cada una (para el puntaje por comunas de distancia).

Uso:  pip install shapely
      python scripts/build_comunas.py
"""
import json, urllib.parse, urllib.request
from pathlib import Path

from shapely.geometry import LineString, Polygon, mapping
from shapely.ops import polygonize, unary_union

ROOT = Path(__file__).resolve().parent.parent

COMUNAS = {
    "Santiago", "Providencia", "Las Condes", "Ñuñoa", "La Reina", "Vitacura", "Lo Barnechea",
    "Macul", "Peñalolén", "La Florida", "Puente Alto", "San Joaquín", "San Miguel", "La Cisterna",
    "El Bosque", "San Bernardo", "La Granja", "La Pintana", "San Ramón", "Lo Espejo",
    "Pedro Aguirre Cerda", "Cerrillos", "Maipú", "Estación Central", "Quinta Normal", "Lo Prado",
    "Pudahuel", "Cerro Navia", "Renca", "Quilicura", "Conchalí", "Independencia", "Recoleta", "Huechuraba",
}

# Contorno aproximado de la zona urbana (lng, lat)
URBANO = Polygon([
    (-70.73, -33.34), (-70.62, -33.35), (-70.52, -33.35), (-70.50, -33.40), (-70.52, -33.49),
    (-70.55, -33.63), (-70.72, -33.63), (-70.80, -33.54), (-70.80, -33.43),
])

QUERY = """[out:json][timeout:180];
area["name"="Región Metropolitana de Santiago"]["admin_level"="4"]->.r;
rel(area.r)["admin_level"="8"]["boundary"="administrative"];
out geom;"""


def main():
    cache = ROOT / "scripts" / ".cache" / "osm_comunas.json"
    if not cache.exists():
        req = urllib.request.Request(
            "https://overpass-api.de/api/interpreter",
            data=urllib.parse.urlencode({"data": QUERY}).encode(),
            headers={"User-Agent": "comunas-fetch/1.0"},
        )
        print("Descargando límites desde OpenStreetMap (puede tardar ~1 min; si da 502, reintenta)…")
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_bytes(urllib.request.urlopen(req, timeout=300).read())
    elements = json.loads(cache.read_text(encoding="utf-8"))["elements"]

    shapes = {}
    for rel in elements:
        name = rel["tags"].get("name")
        if name not in COMUNAS:
            continue
        lines = [LineString([(p["lon"], p["lat"]) for p in m["geometry"]])
                 for m in rel["members"] if m["type"] == "way" and m.get("role") == "outer"]
        shape = unary_union(list(polygonize(unary_union(lines)))).intersection(URBANO)
        if shape.is_empty:
            print(f"  {name}: vacío tras recortar, se omite")
            continue
        shapes[name] = shape

    features = []
    for name, shape in shapes.items():
        # Vecinas: comparten más de ~200 m de borde (con los bordes sin simplificar, que en OSM
        # son exactamente las mismas líneas). Así no cuentan las que solo se tocan en una esquina.
        vecinas = sorted(n for n, s in shapes.items()
                         if n != name and shape.buffer(1e-5).intersection(s.boundary).length > 0.002)
        simple = shape.simplify(0.0005, preserve_topology=True)
        geom = json.loads(json.dumps(mapping(simple)), parse_float=lambda x: round(float(x), 5))
        features.append({"type": "Feature", "properties": {"name": name, "vecinas": vecinas}, "geometry": geom})
        print(f"  {name}: {', '.join(vecinas)}")

    out = {"type": "FeatureCollection", "features": sorted(features, key=lambda f: f["properties"]["name"])}
    (ROOT / "comunas.geojson").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"{len(features)} comunas → comunas.geojson")


if __name__ == "__main__":
    main()

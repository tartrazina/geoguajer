# ¿Dónde chucha estoy? (POC)

Juego tipo "adivina dónde estás" en Santiago de Chile, con imágenes de Mapillary.

## Correrlo

1. Crea una cuenta en Mapillary y registra una app en https://www.mapillary.com/dashboard/developers. Copia el **Client Token** (empieza con `MLY|`).
2. `cp config.example.js config.js` y pega el token.
3. `python3 -m http.server 8000` y abre http://localhost:8000

## Límites de comunas

`comunas.geojson` (límites de OpenStreetMap, recortados a la zona urbana) se usa para elegir
puntos al azar por comuna, para decir en qué comuna estaba la imagen y (con las comunas vecinas
de cada una) para el puntaje por comunas de distancia:

    pip install shapely
    python scripts/build_comunas.py

## Lugares conocidos

`pois.json` junta lugares de OpenStreetMap (Metro, malls, estadios, universidades, museos, plazas,
parques, monumentos, iglesias, hospitales y atracciones) con la imagen 360° de Mapillary más cercana,
y su "fama" (en cuántas Wikipedias tiene artículo):

    pip install shapely mapbox-vector-tile
    python scripts/build_pois.py

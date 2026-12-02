const ROUNDS = 5;
const MAX_PTS = 5000;
const TOKEN = window.MAPILLARY_TOKEN;
const CENTER = [-33.47, -70.64];

const $ = (id) => document.getElementById(id);
const fmtInt = (n) => n.toLocaleString('es-CL');
const fmtDist = (km) => (km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(km < 10 ? 2 : 1).replace('.', ',')} km`);
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ============ Comunas (comunas.geojson) ============
let COMUNAS = [];

// GeoJSON usa [lng, lat]
function inRing([lng, lat], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inGeometry(pt, geom) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  return polys.some(([outer, ...holes]) => inRing(pt, outer) && !holes.some((h) => inRing(pt, h)));
}
const comunaAt = (lat, lng) => COMUNAS.find((c) => inGeometry([lng, lat], c.geometry))?.properties.name;

// Una comuna al azar (todas con la misma probabilidad) y un punto al azar dentro de ella.
function randomPoint() {
  const c = COMUNAS[Math.floor(Math.random() * COMUNAS.length)];
  const coords = c.geometry.coordinates.flat(c.geometry.type === 'Polygon' ? 1 : 2);
  const lngs = coords.map((p) => p[0]), lats = coords.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...lngs), Math.max(...lngs), Math.min(...lats), Math.max(...lats)];
  while (true) {
    const pt = [x0 + Math.random() * (x1 - x0), y0 + Math.random() * (y1 - y0)];
    if (inGeometry(pt, c.geometry)) return [pt[1], pt[0]];
  }
}

// ============ Calles al azar (búsqueda en vivo en Mapillary) ============
async function searchPano() {
  const [lat, lng] = randomPoint();
  const d = 0.004; // ~900 m de lado
  const url = 'https://graph.mapillary.com/images'
    + `?access_token=${encodeURIComponent(TOKEN)}&fields=id,geometry&limit=25&is_pano=true`
    + `&bbox=${lng - d},${lat - d},${lng + d},${lat + d}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { data } = await res.json();
  if (!data || !data.length) throw new Error('sin panorámicas');
  const img = data[Math.floor(Math.random() * data.length)];
  const [lng1, lat1] = img.geometry.coordinates;
  return { id: img.id, lat: lat1, lng: lng1, comuna: comunaAt(lat1, lng1) };
}

// La API es lenta (3-20 s): 3 búsquedas a la vez y nos quedamos con la primera que encuentre algo.
async function findPano() {
  for (let i = 0; i < 6; i++) {
    try { return await Promise.any([searchPano(), searchPano(), searchPano()]); } catch {}
  }
  throw new Error('No encontré imágenes 360°');
}

let pending = null; // búsqueda de la próxima calle, lanzada por adelantado
const prefetch = () => { pending = findPano().catch(() => null); };

// ============ Lugares (pois.json) y dificultad ============
let POIS = null;
// "fama" = en cuántas Wikipedias (idiomas) tiene artículo el lugar.
// Un lugar es conocido si tiene artículo en al menos 3 idiomas; a los malls les basta con 1,
// porque son muy reconocibles en Santiago pero casi no aparecen en Wikipedias extranjeras.
// Si la imagen no está "justo ahí", solo cuenta como conocido si es muy famoso (estadios, museos grandes).
const isNotorio = (p) => {
  if (p.cat === 'metro') return false;
  const min = p.cat === 'mall' ? 1 : 3;
  return p.fama >= min && (p.nivel === 'justo' || p.fama >= 10);
};

const TIERS = {
  metro:   { label: 'Fácil · Metro', cls: 'easy', test: (p) => p.cat === 'metro' && p.nivel === 'justo' },
  notorio: { label: 'Media · Lugar conocido', cls: 'mid', test: isNotorio },
  calle:   { label: 'Difícil · Calle cualquiera', cls: 'hard' },
  poco:    { label: 'Difícil · Lugar menos conocido', cls: 'hard', test: (p) => p.cat !== 'metro' && !isNotorio(p) },
};
const CLASSIC = ['metro', 'notorio', 'notorio', 'calle', 'poco'];

const tierOf = (p) => ['metro', 'notorio', 'poco'].find((t) => TIERS[t].test(p)) || 'notorio';

function pickPoi(tier, used) {
  const p = shuffle(POIS.pois.filter((x) => TIERS[tier].test(x) && !used.has(x.id)))[0];
  if (p) used.add(p.id);
  return p;
}

function buildRounds(mode) {
  if (mode === 'calles' || !POIS) return Array.from({ length: ROUNDS }, () => ({ tier: 'calle' }));
  if (mode === 'custom') return shuffle(selectedPois()).slice(0, ROUNDS).map((p) => ({ tier: tierOf(p), poi: p }));
  const used = new Set();
  return CLASSIC.map((tier) => {
    if (tier === 'calle') return { tier };
    const poi = pickPoi(tier, used);
    return poi ? { tier, poi } : { tier: 'calle' };
  });
}

// ============ Estado ============
let mode = 'clasico';
let rounds = [];      // [{tier, poi?}]
let round = 0;        // 1-based
let total = 0;
let results = [];     // resultados de cada ronda
let target = null, guess = null;
let viewer = null;

// ============ Mapa ============
const map = L.map('map', { zoomControl: false }).setView(CENTER, 11);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '© OpenStreetMap',
}).addTo(map);
L.control.zoom({ position: 'topright' }).addTo(map);
const layer = L.layerGroup().addTo(map);
$('guess').addEventListener('transitionend', () => map.invalidateSize());

const pinIcon = (color) => L.divIcon({
  className: '',
  html: `<svg width="26" height="36" viewBox="0 0 26 36"><path d="M13 0C5.8 0 0 5.8 0 13c0 9.8 13 23 13 23s13-13.2 13-23C26 5.8 20.2 0 13 0z" fill="${color}" stroke="#fff" stroke-width="2"/><circle cx="13" cy="13" r="4.5" fill="#fff"/></svg>`,
  iconSize: [26, 36], iconAnchor: [13, 36],
});
const GUESS_ICON = pinIcon('#2f6fe0');
const TARGET_ICON = pinIcon('#d52b1e');

map.on('click', (e) => {
  if (!target || document.body.classList.contains('result') || document.body.classList.contains('final')) return;
  guess = { lat: e.latlng.lat, lng: e.latlng.lng };
  layer.clearLayers();
  L.marker(e.latlng, { icon: GUESS_ICON }).addTo(layer);
  $('guess-btn').disabled = false;
  $('guess-btn').innerHTML = 'Adivinar <kbd>Enter</kbd>';
});

function resizeMap(fn) {
  setTimeout(() => { map.invalidateSize(); if (fn) fn(); }, 260);
}

// ============ Puntaje ============
function distanceKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const score = (km) => Math.round(MAX_PTS * Math.exp(-km / 1.5));

// ============ Rondas ============
function setLoading(text, isError = false) {
  document.body.classList.toggle('loading', !!text);
  document.body.classList.toggle('loading-error', isError);
  if (text) $('loading-text').textContent = text;
}

async function resolveTarget(r) {
  if (r.poi) return { ...r.poi };
  const t = (pending && (await pending)) || (await findPano());
  pending = null;
  if (rounds.slice(round).some((x) => !x.poi)) prefetch(); // quedan más calles: buscar la siguiente
  return t;
}

// En una imagen 360°, la columna central (x = 0.5) mira hacia la brújula de la cámara.
async function faceHeading(heading) {
  const img = await viewer.getImage();
  const compass = img.computedCompassAngle ?? img.compassAngle;
  if (compass == null) return;
  const x = (((0.5 + (heading - compass) / 360) % 1) + 1) % 1;
  viewer.setCenter([x, 0.5]);
}

async function showTarget() {
  await viewer.moveTo(target.id);
  if (target.heading != null) await faceHeading(target.heading);
}

async function startRound() {
  round++;
  if (round > rounds.length) return showFinal();
  const r = rounds[round - 1];
  guess = null; target = null;
  layer.clearLayers();
  document.body.classList.remove('result', 'map-open');
  $('result').hidden = true;
  $('guess-btn').disabled = true;
  $('guess-btn').textContent = 'Pon un pin en el mapa';
  $('map-toggle').textContent = '🗺️ Abrir mapa';
  $('round').textContent = `Ronda ${round}/${rounds.length}`;
  $('tier').textContent = TIERS[r.tier].label;
  $('tier').className = `chip ${TIERS[r.tier].cls}`;
  $('total').textContent = `${fmtInt(total)} pts`;
  map.setView(CENTER, 11);
  resizeMap();

  setLoading(r.poi ? 'Cargando imagen…' : 'Buscando una calle en Santiago…');
  try {
    target = await resolveTarget(r);
    if (!viewer) viewer = new mapillary.Viewer({ accessToken: TOKEN, container: 'viewer', component: { cover: false } });
    await showTarget();
    setLoading(null);
  } catch (err) {
    setLoading(`No se pudo cargar la imagen (${err.message}). Recarga la página.`, true);
  }
}

function submitGuess() {
  if (!guess || !target) return;
  const km = distanceKm(guess, target);
  const pts = score(km);
  total += pts;
  const r = rounds[round - 1];
  const title = target.name || (target.comuna ? `Una calle de ${target.comuna}` : 'Una calle de Santiago');
  const sub = target.name ? `${POIS.categorias[target.cat]} · ${target.comuna}` : 'Calle al azar';
  results.push({ tier: r.tier, title, sub, km, pts, target, guess });

  drawRound(guess, target, true);
  document.body.classList.remove('map-open');
  document.body.classList.add('result');
  resizeMap(() => map.fitBounds(L.latLngBounds([[guess.lat, guess.lng], [target.lat, target.lng]]).pad(0.35), { maxZoom: 16 }));

  $('total').textContent = `${fmtInt(total)} pts`;
  $('r-title').textContent = title;
  $('r-sub').textContent = sub;
  $('r-pts').textContent = fmtInt(pts);
  $('r-dist').textContent = km < 0.05 ? '¡En el clavo! 🎯' : `Tu pin quedó a ${fmtDist(km)}`;
  $('r-bar').style.width = '0';
  requestAnimationFrame(() => requestAnimationFrame(() => { $('r-bar').style.width = `${(pts / MAX_PTS) * 100}%`; }));
  $('next-btn').innerHTML = `${round === rounds.length ? 'Ver resultado final' : 'Siguiente'} <kbd>Enter</kbd>`;
  $('result').hidden = false;
}

function drawRound(g, t, withLabel) {
  L.polyline([[g.lat, g.lng], [t.lat, t.lng]], { color: '#111', weight: 2, dashArray: '6 6' }).addTo(layer);
  L.marker([g.lat, g.lng], { icon: GUESS_ICON }).addTo(layer);
  const m = L.marker([t.lat, t.lng], { icon: TARGET_ICON }).addTo(layer);
  if (withLabel && t.name) m.bindTooltip(t.name, { permanent: true, direction: 'top', offset: [0, -34], className: 'poi-label' });
}

function showFinal() {
  round = rounds.length;
  $('result').hidden = true;
  document.body.classList.remove('result');
  document.body.classList.add('final');
  layer.clearLayers();
  results.forEach((h) => drawRound(h.guess, h.target, false));
  const pts = results.flatMap((h) => [[h.guess.lat, h.guess.lng], [h.target.lat, h.target.lng]]);
  resizeMap(() => pts.length && map.fitBounds(L.latLngBounds(pts).pad(0.15), { maxZoom: 15 }));

  $('f-total').textContent = fmtInt(total);
  $('f-max').textContent = `/ ${fmtInt(rounds.length * MAX_PTS)}`;
  $('f-rows').innerHTML = '';
  results.forEach((h) => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="dot ${TIERS[h.tier].cls}"></span><span class="name"></span><span class="pts">${fmtInt(h.pts)}</span>`;
    li.querySelector('.name').textContent = h.title;
    const small = document.createElement('small');
    small.textContent = fmtDist(h.km);
    li.querySelector('.name').append(small);
    li.title = `${h.title} — ${h.sub}`;
    li.addEventListener('click', () => map.fitBounds(L.latLngBounds([[h.guess.lat, h.guess.lng], [h.target.lat, h.target.lng]]).pad(0.35), { maxZoom: 16 }));
    $('f-rows').append(li);
  });
  $('share-btn').textContent = 'Copiar resultado';
  $('final').hidden = false;
}

function shareText() {
  const squares = results.map((h) => (h.pts >= 4000 ? '🟩' : h.pts >= 2000 ? '🟨' : '🟥')).join('');
  return `Perdido en Stgo — ${fmtInt(total)}/${fmtInt(rounds.length * MAX_PTS)}\n${squares}`;
}

$('guess-btn').addEventListener('click', submitGuess);
$('next-btn').addEventListener('click', startRound);
$('menu-btn').addEventListener('click', showMenu);
$('return-btn').addEventListener('click', () => target && viewer && showTarget().catch(() => {}));
$('map-toggle').addEventListener('click', () => {
  const open = document.body.classList.toggle('map-open');
  $('map-toggle').textContent = open ? '✕ Cerrar mapa' : '🗺️ Abrir mapa';
  resizeMap();
});
$('share-btn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(shareText());
    $('share-btn').textContent = '¡Copiado!';
  } catch {
    $('share-btn').textContent = 'No se pudo copiar';
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || document.body.classList.contains('menu')) return;
  if (!$('result').hidden) { e.preventDefault(); startRound(); }
  else if (guess && !document.body.classList.contains('final')) { e.preventDefault(); submitGuess(); }
});

// ============ Menú ============
function selectedPois() {
  if (!POIS) return [];
  const cats = new Set([...document.querySelectorAll('#cats input:checked')].map((i) => i.value));
  const nivel = document.querySelector('input[name=nivel]:checked').value;
  return POIS.pois.filter((p) => cats.has(p.cat) && (nivel === 'todos' || p.nivel === 'justo'));
}

function updateMenu() {
  mode = document.querySelector('input[name=mode]:checked').value;
  $('pois-opts').hidden = mode !== 'custom';
  if (mode === 'custom') {
    const n = selectedPois().length;
    $('pool-count').textContent = n ? `${fmtInt(n)} lugares disponibles` : 'Elige al menos una categoría';
    $('play-btn').disabled = n === 0;
  } else {
    $('play-btn').disabled = false;
  }
}

function showMenu() {
  $('result').hidden = true;
  $('final').hidden = true;
  document.body.classList.remove('result', 'final', 'map-open');
  setLoading(null);
  document.body.classList.add('menu');
  updateMenu();
}

$('menu').addEventListener('change', updateMenu);
$('play-btn').addEventListener('click', () => {
  rounds = buildRounds(mode);
  round = 0; total = 0; results = [];
  document.body.classList.remove('menu');
  if (rounds.some((r) => !r.poi) && !pending) prefetch();
  startRound();
});

function buildCategoryList() {
  const counts = {};
  POIS.pois.forEach((p) => { counts[p.cat] = (counts[p.cat] || 0) + 1; });
  $('cats').innerHTML = '';
  Object.entries(POIS.categorias).filter(([key]) => counts[key]).forEach(([key, label]) => {
    const l = document.createElement('label');
    l.innerHTML = `<input type="checkbox" value="${key}" checked> <span></span> <small>(${counts[key]})</small>`;
    l.querySelector('span').textContent = label;
    $('cats').append(l);
  });
}

// ============ Inicio ============
if (!TOKEN || TOKEN.startsWith('MLY|PEGA')) {
  document.body.classList.remove('menu');
  setLoading('Falta el token de Mapillary: copia config.example.js a config.js y pega tu token.', true);
} else {
  Promise.all([
    fetch('comunas.geojson').then((r) => r.json()),
    fetch('pois.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ])
    .then(([geo, pois]) => {
      COMUNAS = geo.features;
      L.geoJSON(geo, { interactive: false, style: { color: '#333', weight: 1, opacity: 0.35, fillOpacity: 0 } }).addTo(map);
      POIS = pois;
      if (POIS) {
        buildCategoryList();
      } else {
        // sin pois.json solo queda el modo de calles al azar
        document.querySelectorAll('input[name=mode]').forEach((i) => {
          if (i.value !== 'calles') i.closest('.mode').classList.add('disabled');
        });
        document.querySelector('input[name=mode][value=calles]').checked = true;
      }
      showMenu();
    })
    .catch(() => {
      document.body.classList.remove('menu');
      setLoading('Falta comunas.geojson: corre python scripts/build_comunas.py', true);
    });
}

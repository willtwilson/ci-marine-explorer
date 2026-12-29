// #290 — Weekend planner: static A→B routes + weekend weather/tide/sea-state
// context. A lightweight static Pages planner that extends the #260 viewer.
//
// This planner is a PLANNING AID only. Route geometry/waypoints/distance/ETA
// come ONLY from the canonical #288 spine via the sanitized public bundle
// (src/boating/public_bundle/fixture/), read directly — it NEVER re-routes
// and NEVER modifies geometry in the browser. The direction of a canonical
// path may be reflected (reversed) deterministically, exactly like Hermes'
// route_catalogue_runtime._reflect. Unsupported pairs render an explicit
// "no path" diagnostic with NO fabricated geometry. The conditions panel shows
// weekend weather/tide/sea-state context from the dynamic conditions snapshot
// (conditions.json) with source + freshness labels and VISIBLE stale / missing
// degradation — it never invents numbers, and it never declares any output
// "safe".
//
// It imports the pure helpers from the #260 viewer (app.js) so the render /
// validation / inspection logic is shared and stays in step: validateBundle,
// haversineKm, initialBearing. app.js auto-starts only when its own #260 page
// containers are present, so importing it here is side-effect-free.
import * as maplibregl from 'https://unpkg.com/maplibre-gl@6.9.0/dist/maplibre-gl.mjs';
import { validateBundle, haversineKm, initialBearing } from './app.js';

// Band colours, with a short RGB ramp across each threshold so a colour change
// reads as a fade rather than a cut.
const TRAFFIC_STOPS = [
  { at: 60, lo: [217, 48, 37], hi: [249, 171, 0] },   // red -> amber
  { at: 80, lo: [249, 171, 0], hi: [24, 128, 56] },   // amber -> green
];
const TRAFFIC_RED = '#d93025', TRAFFIC_AMBER = '#f9ab00', TRAFFIC_GREEN = '#188038';
const TRAFFIC_FEATHER = 3;

const PLANNER_CONFIG = Object.freeze({
  basemap: {
    provider: 'OpenFreeMap',
    styleUrl: 'https://tiles.openfreemap.org/styles/liberty',
    attribution: 'Basemap: OpenFreeMap · Map data © OpenStreetMap contributors',
  },
  // Read-only inputs from the #288/#259 canonical spine. Paths are relative to
  // this viewer directory (serve the repository root with `python3 -m http.server`).
  segments: './data/route-segments.json',
  bundle: {
    routes: './data/routes.geojson',
    destinations: './data/destinations.json',
    hazards: './data/hazards.geojson',
    metadata: './data/metadata.json',
    conditions: './data/conditions.json',
  },
  // Default planning speed used ONLY to derive a planning ETA from the
  // canonical distance. This is a planning estimate, not a schedule and not
  // a "go / no-go" recommendation. The user can change it.
  planningSpeedKnots: 27,
  // Passage-check thresholds. These are PLANNING DEFAULTS chosen for a 43 ft
  // planing cruiser at 27 kn — not published boat limits. Change them here;
  // the panel shows them alongside every verdict so a judgement is never
  // mistaken for a manufacturer's figure.
  limits: Object.freeze({
    wind_kt: 20,
    gust_kt: 25,
    hs_m: 1.2,
    visibility_km: 5,
  }),
});

// Latest bundle/conditions/route the passage check reads. Kept in one object
// so the departure-time handler can re-run the check without re-rendering.
const PLANNER_STATE = { bundle: null, conditions: null, feature: null,
  segments: null, pilotageMarks: null };

const KM_PER_NM = 1.852;

// ---------------------------------------------------------------------------
// Small DOM helpers
// ---------------------------------------------------------------------------
function $(id) { return document.getElementById(id); }

// Accept EITHER an element or an id string. Every caller of clearRows/addRow
// passes an element; taking only ids silently no-oped every row in the UI
// (metrics and conditions rendered blank). Coerce instead of changing 20 call
// sites and risking the next one repeating the mistake.
function asEl(target) {
  if (!target) return null;
  return typeof target === 'string' ? $(target) : target;
}

function setText(id, value) {
  const el = asEl(id);
  if (el) el.textContent = value;
}

function clearRows(id) {
  const el = asEl(id);
  if (el) el.textContent = '';
}

function addRow(id, label, value) {
  const el = asEl(id);
  if (!el) return;
  const div = document.createElement('div');
  div.className = 'planner-row';
  const k = document.createElement('span');
  k.textContent = label;
  const v = document.createElement('strong');
  v.textContent = value;
  div.append(k, v);
  el.appendChild(div);
}

function setClassBadge(el, className, text) {
  el.className = '';
  el.classList.add('cond-badge', className);
  el.textContent = text;
}

// ---------------------------------------------------------------------------
// Pair resolution (read-only lookup into the canonical bundle — no routing)
// ---------------------------------------------------------------------------
function findPairFeature(routes, origin, destination) {
  if (!origin || !destination) return null;
  for (const feature of routes) {
    const props = feature.properties;
    // The bundle stores each unordered pair once in canonical src_id->dst_id
    // order. Match the unordered pair {origin, destination}.
    const a = props.src_id;
    const b = props.dst_id;
    if ((a === origin && b === destination) ||
        (a === destination && b === origin)) {
      return feature;
    }
  }
  return null;
}

// Orient a supported feature's geometry so it runs origin -> destination by
// deterministically reflecting (reversing) the canonical LineString when the
// canonical record is stored destination -> origin. This is the SAME
// deterministic reversal as Hermes' route_catalogue_runtime._reflect and does
// NOT create or modify any geometry in the browser.
function orientLineString(coordinates, wantsOriginFirst, origin) {
  if (wantsOriginFirst) return coordinates;
  return coordinates.slice().reverse();
}

// ---------------------------------------------------------------------------
// Conditions panel (#326): live weather + sea state, provenance + freshness
// ---------------------------------------------------------------------------
// Every rendered value is FCT (forecast/model output) from an EXPLICITLY named
// model, with retrieval + model-run timestamps. This code NEVER declares
// anything safe to sail, never gives a go/no-go answer, and never presents Hs
// as a maximum wave height. Tide has no approved source and always renders as
// unavailable with official-source links only.
const DISPLAY_TZ = 'Europe/Jersey';

function conditionsState(conditions) {
  // Normalise: missing/unparseable snapshot => explicit "unavailable" state.
  if (!conditions || typeof conditions !== 'object') {
    return { status: 'unavailable', reason: 'no snapshot', generatedAt: null,
      dims: {}, schemaVersion: null };
  }
  const status = conditions.status || 'unavailable';
  const dims = (conditions && conditions.dimensions) || {};
  return {
    status,
    reason: null,
    generatedAt: conditions.generated_at || null,
    schemaVersion: conditions.schema_version || null,
    dims,
  };
}

function staleLabel(state) {
  switch (state.status) {
    case 'fresh':
      return 'Fresh — retrieved and model run within thresholds';
    case 'partial':
      return 'Partial — some fields unavailable (n/a)';
    case 'stale':
      return 'Stale — refresh or model run too old';
    case 'unavailable':
      return 'Unavailable — no usable conditions data';
    case 'pending':
      return 'Conditions data pending — free/public source required';
    default:
      return 'Conditions unavailable';
  }
}

function badgeClass(status) {
  switch (status) {
    case 'fresh': return 'fresh';
    case 'partial': return 'partial';
    case 'stale': return 'stale';
    case 'pending': return 'pending';
    default: return 'missing';
  }
}

// Canonical UTC ISO-8601 -> Europe/Jersey local display (GMT/BST). UTC remains
// derivable from what is shown: the UTC value is rendered alongside the local.
function formatLocal(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: DISPLAY_TZ, dateStyle: 'medium', timeStyle: 'short',
      timeZoneName: 'short',
    }).format(d);
  } catch (_e) {
    return null;  // caller falls back to showing UTC only
  }
}

function formatUtc(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace('.000Z', 'Z');
}

function stampText(iso) {
  if (!iso) return 'not stated';
  const local = formatLocal(iso);
  const utc = formatUtc(iso);
  return local ? `${local} (${utc} UTC)` : `${utc} UTC`;
}

function ageHours(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return (Date.now() - d.getTime()) / 3600000;
}

function ageText(iso) {
  const h = ageHours(iso);
  if (h === null) return 'age unknown';
  if (h < 0) return 'timestamp in the future';
  if (h < 1) return `${Math.round(h * 60)} min ago`;
  return `${h.toFixed(1)} h ago`;
}

// Approved precision: kt integer, Hs 0.1 m, periods integer seconds,
// direction FROM in true degrees rounded to the nearest 10 deg + cardinal.
function fmtInt(v, unit) {
  return Number.isFinite(v) ? `${Math.round(v)} ${unit}` : 'n/a';
}
function fmtTenths(v, unit) {
  return Number.isFinite(v) ? `${Number(v).toFixed(1)} ${unit}` : 'n/a';
}
function fmtDir(deg, cardinal) {
  if (!Number.isFinite(deg)) return 'n/a';
  const rounded = ((Math.round(deg / 10) * 10) % 360 + 360) % 360;
  return cardinal
    ? `${rounded}° (${cardinal}) FROM` : `${rounded}° FROM`;
}
function fmtDeg(deg) {
  if (!Number.isFinite(deg)) return 'n/a';
  return `${((Math.round(deg / 10) * 10) % 360 + 360) % 360}°`;
}

const LABEL_LEGEND = 'FCT = forecast/model output · OBS = observation';

// One series row (hourly). Optional missing fields show an explicit n/a.
function addSeriesRow(container, series, fields, title) {
  if (!series) return;
  const div = document.createElement('div');
  div.className = 'cond-series';
  const head = document.createElement('div');
  head.className = 'cond-series-head';
  head.textContent = title;
  div.appendChild(head);
  for (const f of fields) {
    const row = document.createElement('div');
    row.className = 'planner-row';
    const k = document.createElement('span');
    k.textContent = f.label;
    const v = document.createElement('strong');
    v.textContent = f.render(series) ?? 'n/a';
    row.append(k, v);
    div.appendChild(row);
  }
  container.appendChild(div);
}

// Collapsible block ("twisty") used by the Conditions tab so each dimension
// can be rolled up: the tab was one long scroll.
function condFold(container, badge, open, hint) {
  const det = document.createElement('details');
  det.className = 'cond-fold';
  if (open) det.open = true;
  const sum = document.createElement('summary');
  const title = document.createElement('span');
  title.className = 'cond-fold-title';
  title.appendChild(badge);
  sum.appendChild(title);
  if (hint) {
    const h = document.createElement('span');
    h.className = 'cond-fold-hint';
    h.textContent = hint;
    sum.appendChild(h);
  }
  det.appendChild(sum);
  const body = document.createElement('div');
  body.className = 'cond-fold-body';
  det.appendChild(body);
  container.appendChild(det);
  return { det, body, summary: sum };
}

function renderDimension(container, key, dim) {
  const title = key === 'sea_state' ? 'Sea state' : 'Weather';
  const status = (dim && dim.status) || 'unavailable';
  const badge = document.createElement('span');
  badge.className = `cond-badge ${badgeClass(status)}`;
  badge.textContent = `${title}: ${status}`;
  const first = dim && Array.isArray(dim.series) && dim.series.length ? dim.series[0] : null;
  const hint = first
    ? (key === 'weather'
      ? `${fmtInt(first.wind_kt, 'kt')} wind`
      : `${fmtTenths(first.hs_m, 'm')} Hs`)
    : '';
  const body = condFold(container, badge, key === 'weather', hint).body;

  if (!dim || status === 'unavailable') {
    addRow(body, `${title} source`,
      (dim && dim.source) || 'no approved source wired');
    addRow(body, 'Reason', (dim && dim.notes) || 'no data');
    return;
  }

  // Provenance: provider + explicit model, with fallbacks recorded.
  addRow(body, 'Provider', dim.provider || 'n/a');
  addRow(body, 'Model (explicit)', dim.model || 'n/a');
  if (dim.model_selection) addRow(body, 'Model selection', dim.model_selection);
  if (dim.model_fallback_used) {
    addRow(body, 'Fallback', 'yes — primary model unavailable; provenance '
      + 'reflects the model actually used (never averaged)');
  }
  if (Array.isArray(dim.provider_attempts) && dim.provider_attempts.length) {
    addRow(body, 'Provider attempts',
      dim.provider_attempts.map((a) => `${a.model}: ${a.outcome}`).join(' · '));
  }
  addRow(body, 'Retrieved at', `${stampText(dim.retrieved_at)} · `
    + `${ageText(dim.retrieved_at)}`);
  addRow(body, 'Model run at', `${stampText(dim.source_run_at)} · `
    + `${ageText(dim.source_run_at)}`);
  addRow(body, 'Values', LABEL_LEGEND);
  if (Array.isArray(dim.fields_missing) && dim.fields_missing.length) {
    addRow(body, 'Missing fields',
      `${dim.fields_missing.join(', ')} (rendered n/a — dimension is partial)`);
  }
  if (dim.sample && Number.isFinite(dim.sample.lat)) {
    addRow(body, 'Sample point',
      `${dim.sample.lat.toFixed(2)}, ${dim.sample.lon.toFixed(2)} `
      + '(single provider point — no interpolation by Hermes)');
  }
  if (key === 'weather') {
    addSeriesGroup(body, dim.series || [], [
        { label: 'Valid at (FCT)', render: (x) => stampText(x.valid_at) },
        { label: 'Wind (FCT)', render: (x) => fmtInt(x.wind_kt, 'kt') },
        { label: 'Gust (FCT)', render: (x) => fmtInt(x.gust_kt, 'kt') },
        { label: 'Wind from (FCT)',
          render: (x) => fmtDir(x.wind_dir_from_deg, x.wind_dir_from_cardinal) },
      ], 'Hourly weather');
  } else if (key === 'sea_state') {
    addSeriesGroup(body, dim.series || [], [
        { label: 'Valid at (FCT)', render: (x) => stampText(x.valid_at) },
        { label: 'Hs (FCT)', render: (x) => fmtTenths(x.hs_m, 'm') },
        { label: 'Wave period (FCT)',
          render: (x) => fmtInt(x.wave_period_s, 's') },
        { label: 'Wave from (FCT)',
          render: (x) => fmtDir(x.wave_dir_from_deg, x.wave_dir_from_cardinal) },
        { label: 'Swell Hs (FCT)', render: (x) => fmtTenths(x.swell_hs_m, 'm') },
        { label: 'Swell period (FCT)',
          render: (x) => fmtInt(x.swell_period_s, 's') },
        { label: 'Swell from (FCT)',
          render: (x) => fmtDir(x.swell_dir_from_deg, x.swell_dir_from_cardinal) },
        { label: 'Wind-wave Hs (FCT)',
          render: (x) => fmtTenths(x.wind_wave_hs_m, 'm') },
      ], 'Hourly sea state');
    addRow(body, 'Wave height meaning',
      'Hs = significant wave height (mean of the highest third). It is NOT a '
      + 'maximum wave height; individual waves can exceed it.');
  }
}

// Initial bearing (degrees true) from point A to B, [lon, lat] pairs.
function bearingDeg(a, b) {
  const lat1 = a[1] * Math.PI / 180, lat2 = b[1] * Math.PI / 180;
  const dLon = (b[0] - a[0]) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

// Comfort score — port of src/boating/comfort_score.py (aura). Keep the two in
// step: same weights, same thresholds, same "drop what you don't have" rule.
const COMFORT_WEIGHTS = Object.freeze({
  sea_height: 0.26, steepness: 0.14, direction: 0.12, wind: 0.14,
  gust: 0.08, swell: 0.14,
});
// Sunseeker Superhawk 43 (Sunseeker spec PDF): LOA incl. pulpit 13.49 m,
// hull incl. platform 12.45 m. The reference wave height uses the hull — the
// length that meets a sea (the pulpit/overhang adds no buoyancy).
const AURA_HULL_M = 12.45;

function comfortRamp(value, good, bad) {
  if (good === bad) return 100;
  return Math.max(0, Math.min(100, 100 * (bad - value) / (bad - good)));
}

function comfortAngle(a, b) {
  const d = Math.abs((a - b) % 360);
  return d <= 180 ? d : 360 - d;
}

function comfortScore(sample, { courseDeg, speedKt, distanceNm, hullM = AURA_HULL_M }) {
  const ref = 0.09 * hullM;
  const parts = {};
  const add = (k, v) => { if (v != null && Number.isFinite(v)) parts[k] = Math.max(0, Math.min(100, v)); };

  if (sample.hs_m != null) add('sea_height', comfortRamp(sample.hs_m, 0.5 * ref, 2.0 * ref));
  if (sample.hs_m != null && sample.wave_period_s) {
    const st = sample.hs_m / (1.56 * sample.wave_period_s * sample.wave_period_s);
    add('steepness', comfortRamp(st, 0.020, 0.060));
  }
  if (sample.wave_dir_from_deg != null) {
    const rel = comfortAngle(sample.wave_dir_from_deg, courseDeg);
    const head = Math.cos(rel * Math.PI / 180);
    const beam = Math.abs(Math.sin(rel * Math.PI / 180));
    const discomfort = 0.55 * Math.max(head, 0) + 0.45 * beam + 0.25 * Math.max(-head, 0);
    add('direction', 100 * (1 - discomfort));
  }
  if (sample.wind_kt != null) add('wind', comfortRamp(sample.wind_kt, 12, 30));
  if (sample.gust_kt != null) add('gust', comfortRamp(sample.gust_kt, 16, 35));
  if (sample.swell_hs_m != null) {
    let base = comfortRamp(sample.swell_hs_m, 0.5 * ref, 2.2 * ref);
    if (sample.swell_period_s) {
      base *= 0.75 + 0.25 * Math.max(0, Math.min(1, (sample.swell_period_s - 5) / 4));
    }
    add('swell', base);
  }

  const keys = Object.keys(parts);
  if (!keys.length) return null;
  let total = 0, wsum = 0;
  for (const k of keys) { total += parts[k] * COMFORT_WEIGHTS[k]; wsum += COMFORT_WEIGHTS[k]; }
  total /= wsum;
  if (Number.isFinite(distanceNm) && Number.isFinite(speedKt) && speedKt > 0) {
    const hours = distanceNm / speedKt;
    total -= Math.min(12, Math.max(0, hours - 1) * 2);
  }
  total = Math.max(0, Math.min(100, total));
  const band = total >= 80 ? 'comfortable' : total >= 60 ? 'lively'
    : total >= 40 ? 'uncomfortable' : 'rough';
  return { score: Math.round(total * 10) / 10, band, components: parts };
}

function nextHourLocal() {
  const d = new Date();
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:00`;
}

function hourStamp(date) {
  const d = new Date(date);
  d.setMinutes(0, 0, 0);
  return d.toISOString().slice(0, 13) + ':00:00Z';
}

// Nearest hourly sample within 90 minutes, else null. Never interpolates.
function sampleSeries(series, when) {
  if (!Array.isArray(series) || !series.length || !when) return null;
  const want = new Date(hourStamp(when)).getTime();
  let best = null, bestGap = Infinity;
  for (const row of series) {
    if (!row.valid_at) continue;
    const gap = Math.abs(new Date(row.valid_at).getTime() - want);
    if (gap < bestGap) { bestGap = gap; best = row; }
  }
  return bestGap <= 90 * 60 * 1000 ? best : null;
}

// Passage check: compares the forecast at departure and at ETA against the
// planning limits, and says which limit is exceeded. It is a filter over the
// same FCT series shown above — one forecast point, not along-track sampling.
// Paint the selected route's segments in the band colour for the forecast bin
// nearest to the chosen departure time (3-hourly bins, like a traffic map).
function paintRouteSegments(pairId, departure, speed) {
  const src = map && map.getSource && map.getSource('planner-segments');
  if (!src) return null;
  const data = PLANNER_STATE.segments;
  const route = data && data.routes ? data.routes[pairId] : null;
  if (!route || !Array.isArray(route.segments) || !route.segments.length) {
    src.setData({ type: 'FeatureCollection', features: [] });
    return null;
  }
  const bins = data.bins || [];
  let binIdx = 0, best = Infinity;
  for (let i = 0; i < bins.length; i += 1) {
    const gap = Math.abs(new Date(bins[i]).getTime() - departure.getTime());
    if (gap < best) { best = gap; binIdx = i; }
  }
  const speedKn = speed || PLANNER_CONFIG.planningSpeedKnots;
  const depMs = departure.getTime();
  const segs = [];
  for (const seg of route.segments) {
    // Score each strip at the forecast hour the boat is actually on it
    // (departure + midpoint ETA), interpolated over the 3 h bins; fall back to
    // the departure bin when the passage runs past the end of the forecast.
    let score = null;
    if (Array.isArray(seg.scores)) {
      const midNm = ((seg.from_nm || 0) + (seg.to_nm || 0)) / 2;
      score = segmentScoreAt(seg, depMs + (midNm / speedKn) * 3600e3);
      if (score == null) score = seg.scores[binIdx];
    }
    if (score == null || !Array.isArray(seg.coords) || seg.coords.length < 2) continue;
    segs.push({ from: seg.from_nm, to: seg.to_nm, coords: seg.coords, score });
  }
  // One line with a line-gradient: colours follow the score along the route and
  // fade across each band threshold instead of stopping dead.
  const built = buildTrafficLine(segs, data.step_nm || 1);
  src.setData(built.feature || { type: 'FeatureCollection', features: [] });
  if (built.gradient && map.setPaintProperty) {
    map.setPaintProperty('planner-segment-line', 'line-gradient', built.gradient);
  }
  for (const id of ['planner-route-line', 'planner-route-waypoints']) {
    if (map.getLayer && map.getLayer(id)) {
      map.setLayoutProperty(id, 'visibility', built.feature ? 'none' : 'visible');
    }
  }
  const segMean = segs.length
    ? segs.reduce((a, x) => a + x.score, 0) / segs.length : null;
  const caption = `${DEPARTURE.mode === 'auto' ? 'auto' : 'manual'} departure `
    + `${clockHM(depMs)}` + (segMean != null ? ` \u00b7 mean ${segMean.toFixed(0)}` : '');
  updateSegmentLegend(!!built.feature, binIdx, bins, caption);
  PLANNER_STATE.segmentBin = bins[binIdx] || null;
  PLANNER_STATE.segmentPair = pairId;
  // Invisible wide hit target: one feature per strip so a tap can name it.
  const hitSrc = map.getSource && map.getSource('planner-segment-hit');
  if (hitSrc) {
    hitSrc.setData({ type: 'FeatureCollection', features: segs.map((seg, i) => ({
      type: 'Feature',
      properties: { idx: i, pair_id: pairId, from_nm: seg.from, to_nm: seg.to,
        score: seg.score },
      geometry: { type: 'LineString', coordinates: seg.coords },
    })) });
  }
  return { features: built.feature ? [built.feature] : [], bin: bins[binIdx],
    count: segs.length, scores: segs.map((x) => x.score) };
}

// Tap/click a strip: a small card with the score, band, distance along the
// route and the forecast hour. Closes on click away (MapLibre's closeOnClick
// plus a document listener for clicks outside the map).
let segmentPopup = null;

function segmentBandLabel(score) {
  if (score >= 80) return 'comfortable';
  if (score >= 60) return 'lively';
  return 'uncomfortable';
}

// The two comfort terms dragging this strip's score most at the time the boat
// is on it (codes come from build_route_segments.py). One popup line, max.
const FACTOR_LABELS = {
  s: 'sea height', p: 'steepness', d: 'wave direction', w: 'wind',
  g: 'gusts', v: 'swell', t: 'wind against tide',
};
function segmentFactors(pairId, idx) {
  const data = PLANNER_STATE.segments;
  const route = data && data.routes ? data.routes[pairId] : null;
  const seg = route && route.segments ? route.segments[idx] : null;
  if (!seg || !seg.factors || !String(seg.factors).length) return null;
  const depEl = $('departure-time');
  const depMs = depEl && depEl.value ? new Date(depEl.value).getTime() : Date.now();
  const speedInput = $('planning-speed');
  const speed = speedInput && Number(speedInput.value)
    ? Number(speedInput.value) : PLANNER_CONFIG.planningSpeedKnots;
  const mid = ((seg.from_nm || 0) + (seg.to_nm || 0)) / 2;
  const tMs = depMs + (mid / speed) * 3600e3;
  const bins = data.bins || [];
  const stepMs = (data.bin_hours || 3) * 3600e3;
  const bi = Math.max(0, Math.min(bins.length - 1,
    Math.round((tMs - new Date(bins[0]).getTime()) / stepMs)));
  const code = String(seg.factors || '').slice(bi * 2, bi * 2 + 2);
  const labels = [...new Set(code.split('')
    .map((c) => FACTOR_LABELS[c]).filter(Boolean))];
  return labels.length ? { labels, bin: bins[bi] } : null;
}

function showSegmentPopup(lngLat, props) {
  if (!map) return;
  const score = Number(props.score);
  const colour = score >= 80 ? TRAFFIC_GREEN : score >= 60 ? TRAFFIC_AMBER : TRAFFIC_RED;
  const bin = PLANNER_STATE.segmentBin
    ? new Date(PLANNER_STATE.segmentBin).toISOString().slice(11, 16) + 'Z' : '';
  const pair = String(props.pair_id || PLANNER_STATE.segmentPair || '')
    .replace('->', ' \u2192 ');
  const facInfo = segmentFactors(String(props.pair_id || PLANNER_STATE.segmentPair || ''),
    Number(props.idx));
  const fac = facInfo ? facInfo.labels : null;
  const facBin = facInfo && facInfo.bin
    ? new Date(facInfo.bin).toISOString().slice(11, 16) + 'Z' : null;
  const from = Number(props.from_nm).toFixed(0);
  const to = Number(props.to_nm).toFixed(0);
  const html = '<div class="seg-pop">'
    + `<div class="seg-pop-score"><i style="background:${colour}"></i>`
    + `<strong>${score.toFixed(0)} · ${segmentBandLabel(score)}</strong></div>`
    + `<div class="seg-pop-row">${pair}</div>`
    + `<div class="seg-pop-row">Strip ${from}\u2013${to} nm along the route</div>`
    + ((facBin || bin)
      ? `<div class="seg-pop-row">Forecast ${facBin || bin} · FCT planning score</div>` : '')
    + (fac ? `<div class="seg-pop-row">Main factors: ${fac.join(' · ')}</div>` : '')
    + '</div>';
  if (segmentPopup) segmentPopup.remove();
  segmentPopup = new maplibregl.Popup({
    closeButton: true, closeOnClick: true, maxWidth: '250px',
    className: 'segment-popup', offset: 12,
  }).setLngLat(lngLat).setHTML(html).addTo(map);
  segmentPopup.on('close', () => { segmentPopup = null; });
}

// Walks the route once, scoring at fine intervals, and turns the colour runs
// into a line-gradient expression (line-progress -> colour).
function buildTrafficLine(segs, stepNm) {
  if (!segs.length) return {};
  const chain = [segs[0].coords[0]];
  for (const s of segs) chain.push(s.coords[s.coords.length - 1]);
  const cum = [0];
  for (let i = 1; i < chain.length; i += 1) {
    cum.push(cum[i - 1] + haversineKm(chain[i - 1], chain[i]) / KM_PER_NM);
  }
  const total = cum[cum.length - 1];
  if (!(total > 0)) return {};
  const blend = Math.min(0.35, stepNm * 0.35);
  const scoreAt = (d) => {
    let idx = segs.findIndex((x) => d >= x.from && d < x.to);
    if (idx < 0) idx = segs.length - 1;
    let v = segs[idx].score;
    if (idx > 0 && d < segs[idx].from + blend) {
      const t = Math.max(0, Math.min(1, (d - (segs[idx].from - blend)) / (2 * blend)));
      v = segs[idx - 1].score + (segs[idx].score - segs[idx - 1].score) * t;
    } else if (idx < segs.length - 1 && d > segs[idx].to - blend) {
      const t = Math.max(0, Math.min(1, (d - (segs[idx].to - blend)) / (2 * blend)));
      v = segs[idx].score + (segs[idx + 1].score - segs[idx].score) * t;
    }
    return v;
  };
  const n = Math.max(60, Math.ceil(total / 0.05));
  const stops = [];
  let last = null;
  for (let k = 0; k <= n; k += 1) {
    const prog = k / n;
    const col = trafficColour(scoreAt(total * prog));
    if (col !== last) {
      if (stops.length && stops[stops.length - 1][0] === prog) stops.pop();
      stops.push([prog, col]);
      last = col;
    }
  }
  if (!stops.length) return {};
  if (stops[0][0] > 0) stops.unshift([0, stops[0][1]]);
  if (stops[stops.length - 1][0] < 1) stops.push([1, stops[stops.length - 1][1]]);
  if (stops.length < 2) stops.push([1, stops[0][1]]);
  const gradient = ['interpolate', ['linear'], ['line-progress']];
  for (const [p, c] of stops) gradient.push(p, c);
  return {
    feature: { type: 'Feature', properties: {},
      geometry: { type: 'LineString', coordinates: chain } },
    gradient,
  };
}

function trafficColour(score) {
  for (const st of TRAFFIC_STOPS) {
    if (Math.abs(score - st.at) <= TRAFFIC_FEATHER) {
      const t = (score - (st.at - TRAFFIC_FEATHER)) / (2 * TRAFFIC_FEATHER);
      const c = st.lo.map((v, i) => Math.round(v + (st.hi[i] - v) * t));
      return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
    }
  }
  return score >= 80 ? TRAFFIC_GREEN : score >= 60 ? TRAFFIC_AMBER : TRAFFIC_RED;
}

// On-map key, so a screenshot explains itself the way a traffic map does.
function updateSegmentLegend(show, binIdx, bins, caption) {
  if (!map) return;
  let el = document.getElementById('segment-legend');
  if (!show) { if (el) el.hidden = true; return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'segment-legend';
    el.innerHTML = '<strong>Passage comfort</strong>'
      + '<div class="seg-row"><i style="background:#188038"></i>≥ 80 · comfortable</div>'
      + '<div class="seg-row"><i style="background:#f9ab00"></i>60–79 · lively</div>'
      + '<div class="seg-row"><i style="background:#d93025"></i>&lt; 60 · uncomfortable</div>'
      + '<div class="seg-bin"></div>';
    map.getContainer().appendChild(el);
  }
  el.hidden = false;
  const bin = bins && bins[binIdx] ? bins[binIdx].slice(11, 16) + 'Z' : '';
  el.querySelector('.seg-bin').textContent = caption
    ? caption + ' · each strip scored at its ETA'
    : (bin ? 'departure forecast ' + bin : '');
}

// ---------------------------------------------------------------------------
// Departure-time modes. Auto scans a window for the most comfortable gate-open
// departure: each strip is scored at the time the boat reaches it, the route
// mean is ranked, and Ports of Jersey gate windows (St Helier — Elizabeth
// Marina) filter the candidates. Manual simply uses #departure-time.
const DEPARTURE = { mode: 'auto', window: 'tomorrow' };

function localDayStart(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function localDateStr(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function localClockMs(dateStr, hhmm) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  return new Date(y, m - 1, d, hh, mm).getTime();
}
function localInputValue(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function clockHM(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
// Sunrise / sunset (civil daylight) for a local calendar date, NOAA sunrise
// equation at the vessel's departure position. Returns null inside polar
// day/night.
function sunTimes(dateStr, lat, lon) {
  const [y, mo, da] = dateStr.split('-').map(Number);
  const n = Math.round((Date.UTC(y, mo - 1, da, 12) - Date.UTC(2000, 0, 1, 12)) / 86400000);
  const rad = Math.PI / 180;
  const jStar = n - lon / 360;
  const M = (357.5291 + 0.98560028 * jStar) % 360;
  const Mr = M * rad;
  const C = 1.9148 * Math.sin(Mr) + 0.02 * Math.sin(2 * Mr) + 0.0003 * Math.sin(3 * Mr);
  const lambda = (M + C + 180 + 102.9372) % 360;
  const lr = lambda * rad;
  const jTransit = 2451545.0 + jStar + 0.0053 * Math.sin(Mr) - 0.0069 * Math.sin(2 * lr);
  const sinDec = Math.sin(lr) * Math.sin(23.44 * rad);
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosOmega = (Math.sin(-0.833 * rad) - Math.sin(lat * rad) * sinDec)
    / (Math.cos(lat * rad) * cosDec);
  if (cosOmega < -1 || cosOmega > 1) return null;
  const omega = Math.acos(cosOmega) / rad;
  const toMs = (J) => (J - 2440587.5) * 86400000;
  return { sunrise: toMs(jTransit - omega / 360), sunset: toMs(jTransit + omega / 360) };
}

// Departure position for the daylight calc (Jersey, used only for sunrise and
// sunset — ±1 minute is plenty for a daylight filter).
function daylightPosition() {
  const dests = (PLANNER_STATE.bundle && PLANNER_STATE.bundle.destinations) || [];
  const em = dests.find((d) => d.name === 'Elizabeth Marina');
  const pt = em && Array.isArray(em.display_point) ? em.display_point : [-2.1172, 49.1816];
  return { lat: pt[1], lon: pt[0] };
}
function daylightFor(ms) {
  const pos = daylightPosition();
  const s = sunTimes(localDateStr(new Date(ms)), pos.lat, pos.lon);
  return s;
}

function fareLabel(ms) {
  return new Date(ms).toLocaleString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Jersey' });
}

// Gate (sill) windows for a local calendar date: [{openMs, closeMs}]. Returns
// null when the tide table has no row for that date (e.g. next month).
function gateWindows(dateStr) {
  const tides = PLANNER_STATE.tides;
  const day = tides && tides.days ? tides.days.find((x) => x.date === dateStr) : null;
  if (!day || !day.gates) return null;
  const out = [];
  for (const g of Object.values(day.gates)) {
    if (!g || !g.open || !g.closed || !g.high) continue;
    let open = localClockMs(dateStr, g.open);
    let close = localClockMs(dateStr, g.closed);
    const high = localClockMs(dateStr, g.high);
    if (open > high) open -= 86400e3;   // gate opened the previous evening
    if (close < high) close += 86400e3;
    out.push({ openMs: open, closeMs: close });
  }
  return out.length ? out : null;
}

// Score of one strip at an arbitrary instant, interpolated linearly between
// the 3 h forecast bins; null when the instant is outside the series.
function segmentScoreAt(seg, timeMs) {
  const data = PLANNER_STATE.segments;
  const bins = (data && data.bins) || [];
  const stepMs = ((data && data.bin_hours) || 3) * 3600e3;
  if (!Array.isArray(seg.scores) || !seg.scores.length || !bins.length) return null;
  const f = (timeMs - new Date(bins[0]).getTime()) / stepMs;
  if (!(f >= 0) || f > seg.scores.length - 1) return null;
  const i = Math.min(seg.scores.length - 2, Math.floor(f));
  const t = f - i;
  const a = seg.scores[i];
  const b = seg.scores[i + 1];
  if (a == null || b == null) return a != null ? a : b;
  return a + (b - a) * t;
}

// Route comfort at a departure instant: linear interpolation of each strip's
// 3 h score series at the time the boat reaches that strip's midpoint.
function routeComfortAt(pairId, depMs, speedKn) {
  const data = PLANNER_STATE.segments;
  const route = data && data.routes ? data.routes[pairId] : null;
  if (!route || !Array.isArray(route.segments) || !route.segments.length) return null;
  const scores = [];
  for (const seg of route.segments) {
    const mid = ((seg.from_nm || 0) + (seg.to_nm || 0)) / 2;
    const s = segmentScoreAt(seg, depMs + (mid / speedKn) * 3600e3);
    if (s == null) return null;
    scores.push(s);
  }
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const last = route.segments[route.segments.length - 1];
  return { mean, min: Math.min(...scores), max: Math.max(...scores), scores,
    totalNm: last.to_nm || 0 };
}

function departureWindow(kind) {
  const now = new Date();
  const day = localDayStart(now);
  if (kind === 'tomorrow') {
    const s = new Date(day); s.setDate(s.getDate() + 1);
    return [s.getTime(), s.getTime() + 86400e3];
  }
  if (kind === 'weekend') {
    const dow = day.getDay();              // 0 = Sun … 6 = Sat
    const sat = new Date(day);
    if (dow === 0) sat.setDate(sat.getDate() - 1);
    else if (dow !== 6) sat.setDate(sat.getDate() + (6 - dow));
    const start = Math.max(sat.getTime(), now.getTime());
    return [start, sat.getTime() + 2 * 86400e3];   // Sat 00:00 → Mon 00:00
  }
  if (kind === '3days') return [now.getTime(), now.getTime() + 3 * 86400e3];
  return [now.getTime(), now.getTime() + 86400e3];
}

function bestDepartures(pairId, windowKind, speedKn) {
  const [start, end] = departureWindow(windowKind);
  const STEP = 30 * 60e3;
  const departsEM = pairId.startsWith('Elizabeth Marina->');
  const cands = [];
  let gateMissing = false;
  for (let t = Math.ceil(start / STEP) * STEP; t <= end; t += STEP) {
    // Civil daylight: the whole passage must fit between sunrise and sunset.
    const day = daylightFor(t);
    if (!day) continue;
    let gate = null;
    if (departsEM) {
      const wins = gateWindows(localDateStr(new Date(t)));
      if (!wins) gateMissing = true;
      else {
        gate = wins.find((w) => t >= w.openMs && t <= w.closeMs) || null;
        if (!gate) continue;
      }
    }
    const c = routeComfortAt(pairId, t, speedKn);
    if (!c) continue;
    if (t < day.sunrise || t + (c.totalNm / speedKn) * 3600e3 > day.sunset) continue;
    cands.push({ t, gate, day, ...c });
  }
  cands.sort((a, b) => (b.mean - a.mean) || (b.min - a.min) || (a.t - b.t));
  return { cands, gateMissing };
}

function applyAutoDeparture(fromRoute) {
  const props = PLANNER_STATE.feature;
  const box = $('dep-suggestion');
  if (!box) return;
  box.textContent = '';
  if (DEPARTURE.mode !== 'auto' || !props) return;
  const speedInput = $('planning-speed');
  const speed = speedInput && Number(speedInput.value)
    ? Number(speedInput.value) : PLANNER_CONFIG.planningSpeedKnots;
  const res = bestDepartures(props.pair_id, DEPARTURE.window, speed);
  if (!res.cands.length) {
    addRow(box, 'Best departure', 'No gate-open daylight slot inside the forecast '
      + 'window — switch to Manual or widen the window.');
    refreshPassageCheck();
    return;
  }
  const best = res.cands[0];
  addRow(box, 'Best departure', `${fareLabel(best.t)} · mean comfort `
    + `${best.mean.toFixed(0)} · worst strip ${best.min.toFixed(0)}`);
  if (best.day) {
    addRow(box, 'Civil daylight', `${clockHM(best.day.sunrise)}–${clockHM(best.day.sunset)}`
      + ' · passage must fit inside it');
  }
  if (best.gate) {
    addRow(box, 'Gate (St Helier)', `${clockHM(best.gate.openMs)}–${clockHM(best.gate.closeMs)}`
      + ' · Ports of Jersey predicted opening');
  } else if (res.gateMissing) {
    addRow(box, 'Gate', 'Gate times are not in the tide table for this date — check Ports of Jersey.');
  }
  const picks = [];
  for (const c of res.cands) {
    if (!picks.length || picks.every((p) => Math.abs(p.t - c.t) >= 2 * 3600e3)) picks.push(c);
    if (picks.length >= 4) break;
  }
  picks.slice(1).forEach((c) => addRow(box, 'Also good',
    `${fareLabel(c.t)} · mean ${c.mean.toFixed(0)} · worst ${c.min.toFixed(0)}`));
  const depEl = $('departure-time');
  if (depEl) depEl.value = localInputValue(best.t);
  if (fromRoute) {
    const metricsEl = $('planner-metrics');
    if (metricsEl) addRow(metricsEl, 'Best departure (auto)',
      `${fareLabel(best.t)} · mean ${best.mean.toFixed(0)}`);
  }
  refreshPassageCheck();
}

function initDepartureMode() {
  const autoBtn = $('dep-mode-auto');
  const manualBtn = $('dep-mode-manual');
  const autoBox = $('dep-auto-box');
  const manualBox = $('dep-manual-box');
  const winSel = $('dep-window');
  const setMode = (mode) => {
    DEPARTURE.mode = mode;
    if (autoBtn) autoBtn.setAttribute('aria-pressed', mode === 'auto' ? 'true' : 'false');
    if (manualBtn) manualBtn.setAttribute('aria-pressed', mode === 'manual' ? 'true' : 'false');
    if (autoBox) autoBox.hidden = mode !== 'auto';
    if (manualBox) manualBox.hidden = mode !== 'manual';
    const box = $('dep-suggestion');
    if (mode === 'auto') { applyAutoDeparture(false); }
    else { if (box) box.textContent = ''; refreshPassageCheck(); }
  };
  if (autoBtn) autoBtn.addEventListener('click', () => setMode('auto'));
  if (manualBtn) manualBtn.addEventListener('click', () => setMode('manual'));
  if (winSel) winSel.addEventListener('change', () => {
    DEPARTURE.window = winSel.value;
    if (DEPARTURE.mode === 'auto') applyAutoDeparture(false);
  });
}

function refreshPassageCheck() {
  const out = $('passage-check');
  if (!out) return;
  out.textContent = '';
  const props = PLANNER_STATE.feature;
  const cond = PLANNER_STATE.conditions;
  const depEl = $('departure-time');
  if (!props || !cond || !depEl || !depEl.value) {
    addRow(out, 'Passage check', 'Choose a route and a departure time.');
    return;
  }
  const dims = cond.dimensions || {};
  const wx = (dims.weather && dims.weather.series) || [];
  const sea = (dims.sea_state && dims.sea_state.series) || [];
  if (!wx.length || !sea.length) {
    addRow(out, 'Passage check', 'No forecast series available — nothing to compare.');
    return;
  }
  const speedInput = $('planning-speed');
  const speed = speedInput && Number(speedInput.value)
    ? Number(speedInput.value) : PLANNER_CONFIG.planningSpeedKnots;
  const dep = new Date(depEl.value);
  const hours = typeof props.distance_km === 'number'
    ? props.distance_km / (speed * KM_PER_NM) : null;
  const arr = hours != null ? new Date(dep.getTime() + hours * 3600 * 1000) : null;

  const segFeat = paintRouteSegments(props.pair_id, dep, speed);
  if (segFeat && segFeat.count) {
    const sc = segFeat.scores;
    const mean = sc.reduce((a, b) => a + b, 0) / sc.length;
    addRow(out, 'Segments (traffic)', `${segFeat.count} × ~${PLANNER_STATE.segments.step_nm} nm `
      + `· best ${Math.max(...sc).toFixed(0)} · worst ${Math.min(...sc).toFixed(0)} `
      + `· mean ${mean.toFixed(1)} (each strip scored at its ETA from departure)`);
    addRow(out, 'Segment colours', 'green ≥80 · amber 60–79 · red <60 — each '
      + `~${PLANNER_STATE.segments.step_nm} nm segment scored at its own midpoint forecast`);
  }

  const wDep = sampleSeries(wx, dep), wArr = arr ? sampleSeries(wx, arr) : null;
  const sDep = sampleSeries(sea, dep), sArr = arr ? sampleSeries(sea, arr) : null;
  if (!wDep || !sDep) {
    addRow(out, 'Passage check', 'Departure time is outside the forecast window.');
    return;
  }

  const L = PLANNER_CONFIG.limits;
  const exceeds = [];
  const check = (label, value, limit, unit) => {
    if (value == null) return;
    if (value > limit) exceeds.push(`${label} ${value}${unit} > ${limit}${unit}`);
  };
  for (const [w, when] of [[wDep, 'departure'], [wArr, 'arrival']]) {
    if (!w) continue;
    check(`wind (${when})`, w.wind_kt, L.wind_kt, ' kt');
    check(`gust (${when})`, w.gust_kt, L.gust_kt, ' kt');
  }
  for (const [s2, when] of [[sDep, 'departure'], [sArr, 'arrival']]) {
    if (!s2) continue;
    check(`sea (${when})`, s2.hs_m, L.hs_m, ' m');
  }

  const fmtW = (w) => w ? `${w.wind_kt != null ? w.wind_kt : '—'} kt`
    + `${w.gust_kt != null ? ' gust ' + w.gust_kt : ''}`
    + `${w.wind_dir_from_cardinal ? ' ' + w.wind_dir_from_cardinal : ''}` : 'n/a';
  const fmtS = (s2) => s2 ? `${s2.hs_m != null ? s2.hs_m : '—'} m Hs`
    + `${s2.wave_period_s != null ? ' · ' + s2.wave_period_s + ' s' : ''}`
    + `${s2.swell_hs_m != null ? ' · swell ' + s2.swell_hs_m + ' m' : ''}` : 'n/a';

  addRow(out, 'Departure', `${dep.toLocaleString('en-GB', { timeZone: 'Europe/Jersey' })} `
    + `(wind ${fmtW(wDep)}, ${fmtS(sDep)})`);
  if (arr) {
    addRow(out, 'Arrival', `${arr.toLocaleString('en-GB', { timeZone: 'Europe/Jersey' })} `
      + `(${humanHours(hours)} @ ${speed} kn) — wind ${fmtW(wArr)}, ${fmtS(sArr)}`);
  }
  addRow(out, 'Limits (planning, editable)', `wind ${L.wind_kt} kt · gust ${L.gust_kt} kt · Hs ${L.hs_m} m`);
  // Comfort score (same model as src/boating/comfort_score.py), departure and
  // arrival. Weakest component named so the number is explainable.
  const comfortSample = (w, s2) => ({
    wind_kt: w && w.wind_kt, gust_kt: w && w.gust_kt,
    wind_dir_from_deg: w && w.wind_dir_from_deg,
    hs_m: s2 && s2.hs_m, wave_period_s: s2 && s2.wave_period_s,
    wave_dir_from_deg: s2 && s2.wave_dir_from_deg,
    swell_hs_m: s2 && s2.swell_hs_m, swell_period_s: s2 && s2.swell_period_s,
  });
  const distNm = typeof props.distance_km === 'number' ? props.distance_km / KM_PER_NM : null;
  const describe = (c) => {
    if (!c) return 'no data';
    const weakest = Object.entries(c.components).sort((a, b) => a[1] - b[1])[0];
    const weakTxt = weakest ? ` (weakest: ${weakest[0]} ${Math.round(weakest[1])}/100)` : '';
    return `${c.score} — ${c.band}${weakTxt}`;
  };
  if (Number.isFinite(props.course_deg)) {
    const depC = comfortScore(comfortSample(wDep, sDep),
      { courseDeg: props.course_deg, speedKt: speed, distanceNm: distNm });
    addRow(out, 'Comfort at departure (point)', describe(depC));
    if (wArr && sArr) {
      const arrC = comfortScore(comfortSample(wArr, sArr),
        { courseDeg: props.course_deg, speedKt: speed, distanceNm: distNm });
      addRow(out, 'Comfort at arrival (point)', describe(arrC));
    }
  }

  if (!exceeds.length) {
    addRow(out, 'Result', 'Within the planning limits at departure and arrival.');
  } else {
    addRow(out, 'Result', 'Exceeds planning limits: ' + exceeds.join('; '));
  }
  const streamMeta = PLANNER_STATE.segments && PLANNER_STATE.segments.stream;
  if (streamMeta && streamMeta.evaluated) {
    addRow(out, 'Wind against tide', 'Applied in the segment scores — Shom 500 m currents '
      + `on HW Saint-Malo + coefficient (api-maree.fr) · ${Math.round(streamMeta.coverage * 100)}% `
      + 'of segment-hours had a stream; point figures above do not include it.');
  } else {
    addRow(out, 'Wind against tide', 'Not evaluated — no stream reference in this payload.');
  }
  addRow(out, 'Scope', 'Point figures use one forecast point (' + (cond.spatial_policy && cond.spatial_policy.query_points
    ? cond.spatial_policy.query_points[0].lat + ', ' + cond.spatial_policy.query_points[0].lon
    : 'n/a') + ') — not sampled along the route. Forecast values only; '
    + 'traffic segments use a forecast point at each segment midpoint. Not a go / no-go decision.');
}

function renderObservation(container, dim) {
  const status = (dim && dim.status) || 'unavailable';
  const badge = document.createElement('span');
  badge.className = `cond-badge ${badgeClass(status)}`;
  badge.textContent = `Observed (EGJJ): ${status}`;
  const smp = (dim && dim.sample) || {};
  const hint = smp.wind_kt != null
    ? `${smp.wind_kt} kt${smp.temp_c != null ? ' · ' + smp.temp_c + ' °C' : ''}`
    : '';
  const body = condFold(container, badge, false, hint).body;
  if (!dim || status === 'unavailable') {
    addRow(body, 'Observation', (dim && dim.notes) || 'no observation');
    return;
  }
  addRow(body, 'Observed at', `${stampText(dim.observed_at)} · `
    + `${ageText(dim.observed_at)} (OBS — airport, not a sea forecast)`);
  if (smp.wind_kt != null) {
    const dir = smp.wind_dir_deg != null ? `${Math.round(smp.wind_dir_deg)}° ` : '';
    const gust = smp.gust_kt != null ? `, gust ${smp.gust_kt} kt` : '';
    addRow(body, 'Wind (OBS)', `${dir}${smp.wind_kt} kt${gust}`);
  }
  if (smp.temp_c != null) addRow(body, 'Temp (OBS)', `${smp.temp_c} °C`);
  if (smp.pressure_hpa != null) addRow(body, 'QNH (OBS)', `${smp.pressure_hpa} hPa`);
  if (smp.visibility_m != null) {
    addRow(body, 'Visibility (OBS)', `${(smp.visibility_m / 1000).toFixed(1)} km`);
  }
  if (Array.isArray(smp.clouds) && smp.clouds.length) {
    addRow(body, 'Cloud (OBS)', smp.clouds.map((c) =>
      `${c.cover || c.type || ''}${c.baseFt ? ' ' + c.baseFt + ' ft' : ''}`.trim())
      .join(' · '));
  }
  addRow(body, 'Source', dim.source || 'EGJJ METAR');
}

function renderTide(container, dim) {
  const badge = document.createElement('span');
  badge.className = 'cond-badge missing';
  badge.textContent = 'Tide: unavailable';
  const body = condFold(container, badge, false, '').body;
  addRow(body, 'Status', 'unavailable — no approved prediction source');
  addRow(body, 'Note', (dim && dim.note) ||
    'No approved free/re-distributable Channel Islands tide prediction source.');
  addRow(body, 'Sea-level model values',
    'never used — sea_level_height_msl is MSL-referenced and unsuitable for '
    + 'coastal navigation (not inferred here)');
  const links = (dim && dim.reference_links) || [];
  const wrap = document.createElement('div');
  wrap.className = 'planner-row cond-links';
  const k = document.createElement('span');
  k.textContent = 'Official sources (reference only)';
  wrap.appendChild(k);
  const list = document.createElement('strong');
  if (!links.length) {
    list.textContent = 'none listed';
  } else {
    links.forEach((l, i) => {
      if (i) list.appendChild(document.createTextNode(' · '));
      const a = document.createElement('a');
      a.href = l.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = l.label;
      list.appendChild(a);
    });
  }
  wrap.appendChild(list);
  body.appendChild(wrap);
  addRow(body, 'Reuse', 'links are reference-only — official forecast '
    + 'text is never auto-republished');
}

// The snapshot carries 168 hourly points per dimension. Rendering every one
// buries the page in near-identical rows, so show a 3-hourly window for the
// next day and keep the full series one click away.
const COMPACT_STEP_H = 3;
const COMPACT_ROWS = 8;

function compactSeries(series) {
  if (!Array.isArray(series) || !series.length) return { shown: [], rest: [] };
  const upcoming = series.filter((s) => Date.parse(s.valid_at) >= Date.now() - 3600e3);
  const base = upcoming.length ? upcoming : series;
  const shown = [];
  for (let i = 0; i < base.length && shown.length < COMPACT_ROWS; i += COMPACT_STEP_H) {
    shown.push(base[i]);
  }
  const keep = new Set(shown);
  return { shown, rest: series.filter((s) => !keep.has(s)) };
}

function addSeriesGroup(container, series, fields, titlePrefix) {
  const { shown, rest } = compactSeries(series);
  for (const s of shown) {
    addSeriesRow(container, s, fields, `${titlePrefix} — ${formatUtc(s.valid_at)} UTC`);
  }
  if (rest.length) {
    const det = document.createElement('details');
    det.className = 'cond-series-more';
    const sum = document.createElement('summary');
    sum.textContent = `${rest.length} further hourly rows — 3-hourly shown above`;
    det.appendChild(sum);
    for (const s of rest) {
      addSeriesRow(det, s, fields, `${titlePrefix} — ${formatUtc(s.valid_at)} UTC`);
    }
    container.appendChild(det);
  }
}

function renderConditions(conditions) {
  const state = conditionsState(conditions);
  const badge = $('conditions-badge');
  const sourceEl = $('conditions-source');
  const freshnessEl = $('conditions-freshness');
  const valuesEl = $('conditions-values');
  const noteEl = $('conditions-note');

  setClassBadge(badge, badgeClass(state.status), staleLabel(state));

  const generated = state.generatedAt
    ? `${stampText(state.generatedAt)} · ${ageText(state.generatedAt)}`
    : 'not stated';
  freshnessEl.textContent = `Snapshot generated: ${generated}`;

  if (state.status === 'unavailable' && !Object.keys(state.dims).length) {
    sourceEl.textContent = 'Source: none — conditions snapshot missing or '
      + 'unparseable';
    clearRows(valuesEl);
    if (noteEl) {
      noteEl.textContent = 'Conditions are unavailable: the snapshot could not '
        + 'be read. No weather, sea-state or tide value is fabricated — every '
        + 'dimension degrades visibly. Routes are unaffected.';
    }
    return;
  }

  const dims = state.dims;
  sourceEl.textContent = `Schema ${state.schemaVersion || 'unspecified'} · `
    + 'canonical times UTC, displayed Europe/Jersey (GMT/BST)';

  clearRows(valuesEl);
  if (dims.weather) renderDimension(valuesEl, 'weather', dims.weather);
  if (dims.sea_state) renderDimension(valuesEl, 'sea_state', dims.sea_state);
  if (dims.tide) renderTide(valuesEl, dims.tide);
  if (dims.observation) renderObservation(valuesEl, dims.observation);

  if (noteEl) {
    noteEl.textContent = 'Planning context only — FCT (model forecast) values '
      + 'from explicitly named models, with retrieval and model-run times so '
      + 'freshness is auditable. This is not a navigation product, not a '
      + 'go / no-go decision and nothing here is described as safe. Use '
      + 'official forecasts, charts and warnings.';
  }
}

// ---------------------------------------------------------------------------
// Route rendering (reuses #260 layer/style patterns via the shared helpers)
// ---------------------------------------------------------------------------
let map = null;
let routeSourceId = 'planner-route';
let endpointSourceId = 'planner-endpoints';

function clearRoute(mapInstance) {
  if (!mapInstance) return;
  if (mapInstance.getSource(routeSourceId)) {
    mapInstance.getSource(routeSourceId).setData({
      type: 'FeatureCollection', features: [] });
  }
  if (mapInstance.getSource(endpointSourceId)) {
    mapInstance.getSource(endpointSourceId).setData({
      type: 'FeatureCollection', features: [] });
  }
  if (mapInstance.getSource('planner-pilotage-marks')) {
    mapInstance.getSource('planner-pilotage-marks').setData({
      type: 'FeatureCollection', features: [] });
  }
}

// Destination imported from the Digimap marina guide export: coordinates only,
// no validated route. Show the straight-line distance and ETA, and say plainly
// that this is not a passage plan — never draw it as if it were a route.
function renderGuideDestination(bundle, origin, destination, ext) {
  const metricsEl = $('planner-metrics');
  const originRec = (bundle.destinations || []).find((d) => d.name === origin);
  const originPt = originRec && Array.isArray(originRec.display_point)
    ? originRec.display_point : null;
  const speedInput = $('planning-speed');
  const speedKnots = speedInput && Number(speedInput.value)
    ? Number(speedInput.value) : PLANNER_CONFIG.planningSpeedKnots;

  let km = null;
  if (originPt) km = haversineKm(originPt, [ext.lon, ext.lat]);

  addRow(metricsEl, 'Origin', origin);
  addRow(metricsEl, 'Destination', destination);
  addRow(metricsEl, 'Direct line', km != null
    ? `${km.toFixed(1)} km / ${(km / KM_PER_NM).toFixed(1)} nm` : '—');
  addRow(metricsEl, 'Planning ETA', km != null
    ? `${humanHours(km / (speedKnots * KM_PER_NM))} @ ${speedKnots} kn` : '—');
  addRow(metricsEl, 'Route', 'No validated route — straight line only');
  PLANNER_STATE.feature = { distance_km: km, distance_nm: km != null ? km / KM_PER_NM : null,
    course_deg: originPt && km != null ? bearingDeg(originPt, [ext.lon, ext.lat]) : null };
  refreshPassageCheck();

  const diagEl = $('planner-diagnostic');
  diagEl.hidden = false;
  setText('planner-diagnostic-txt',
    `No validated route for ${origin} → ${destination}. ` +
    `Routing coverage stops at the Cotentin coast, so this ${ext.region} ` +
    'destination lies outside the graph. Direct-line distance only — not a ' +
    `passage plan. Guide: ${ext.url}`);
}

// St Helier tides + marina gate windows, from the private Ports of Jersey
// table. Personal use only (predictions are UKHO-licensed upstream), so this
// section simply does not exist on the public deployment.
function renderTides(tides) {
  const section = $('tide-section');
  const values = $('tide-values');
  if (!section || !values) return;
  if (!tides || !Array.isArray(tides.days) || !tides.days.length) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  values.textContent = '';

  const today = new Date().toLocaleDateString('en-CA',
    { timeZone: 'Europe/Jersey' });
  const upcoming = tides.days.filter((d) => d.date >= today).slice(0, 3);

  for (const day of upcoming) {
    const label = day.date === today ? 'Today' : day.date;
    const highs = day.events.filter((e) => e.type === 'high');
    const lows = day.events.filter((e) => e.type === 'low');
    if (highs.length) {
      addRow(values, `${label} — HW`,
        highs.map((e) => `${e.time} · ${e.height_m.toFixed(1)} m`).join('  ·  '));
    }
    if (lows.length) {
      addRow(values, `${label} — LW`,
        lows.map((e) => `${e.time} · ${e.height_m.toFixed(1)} m`).join('  ·  '));
    }
    if (day.gates) {
      const windows = [day.gates.morning, day.gates.afternoon]
        .filter((g) => g && g.open && g.closed)
        .map((g) => `${g.open} → ${g.closed} (HW ${g.high || '—'})`);
      if (windows.length) addRow(values, `${label} — gate`, windows.join('  ·  '));
    }
  }

  setText('tide-source',
    `Source: Ports of Jersey (ports.je) · St Helier · ${tides.month} · ` +
    `retrieved ${new Date(tides.retrieved_at).toLocaleString('en-GB', {
      timeZone: 'Europe/Jersey' })}`);
  setText('tide-note',
    'Predicted heights; weather can shift the actual height by more than ' +
    '0.5 m, and gates may close earlier or open later on neaps. Personal use ' +
    'only — not for redistribution.');
}

function renderRoute(mapInstance, bundle, origin, destination) {
  const metricsEl = $('planner-metrics');
  const diagEl = $('planner-diagnostic');
  clearRows(metricsEl);
  // The diagnostic container OWNS the #planner-diagnostic-txt span that later
  // writes target. Clearing the container destroys that span and every
  // subsequent diagnostic silently writes nowhere. Clear the text instead.
  setText('planner-diagnostic-txt', '');
  PLANNER_STATE.feature = null;
  diagEl.hidden = false;
  clearRoute(mapInstance);

  if (!origin || !destination) {
    setText('planner-diagnostic-txt',
      'Choose an origin and a destination to inspect the canonical route.');
    return;
  }
  if (origin === destination) {
    setText('planner-diagnostic-txt',
      'Origin and destination are the same — there is no route to plan.');
    return;
  }

  const feature = findPairFeature(bundle.routes.features, origin, destination);
  if (!feature) {
    const ext = (bundle.externalDestinations || [])
      .find((d) => d.name === destination);
    if (ext) {
      renderGuideDestination(bundle, origin, destination, ext);
      return;
    }
    setText('planner-diagnostic-txt',
      `No catalogue entry for ${origin} -> ${destination}. ` +
      'This pair is not between two supported public destinations.');
    return;
  }

  const props = feature.properties;
  if (props.state !== 'supported') {
    // Explicit unsupported / no-path diagnostic. NEVER any geometry.
    setText('planner-diagnostic-txt',
      `Unsupported — no path: ${props.src_id} -> ${props.dst_id}. ` +
      `Reason: ${props.reason || 'no public path exists'}. ` +
      'No route is drawn because no path exists in the public bundle.');
    return;
  }

  // Supported: render the CANONICAL geometry, reflected to origin->destination.
  diagEl.hidden = true;
  const canonicalFirstIsOrigin = props.src_id === origin;
  const coords = orientLineString(
    feature.geometry.coordinates, canonicalFirstIsOrigin, origin);

  const routeFeature = {
    type: 'Feature',
    properties: {
      pair_id: props.pair_id,
      state: props.state,
    },
    geometry: {
      type: 'LineString',
      coordinates: coords,
    },
  };
  // Endpoints from the canonical bundle's own coordinates (first / last point).
  const endpointFeatures = [
    { type: 'Feature', properties: { role: 'origin' },
      geometry: { type: 'Point', coordinates: coords[0] } },
    { type: 'Feature', properties: { role: 'destination' },
      geometry: { type: 'Point', coordinates: coords[coords.length - 1] } },
  ];

  if (mapInstance) {
    mapInstance.getSource(routeSourceId).setData({
      type: 'FeatureCollection', features: [routeFeature] });
    mapInstance.getSource(endpointSourceId).setData({
      type: 'FeatureCollection', features: endpointFeatures });
  }

  // Metrics from the CANONICAL bundle properties.
  const distanceKm = props.distance_km;
  const distanceNm = props.distance_nm;
  const waypointCount = props.waypoint_count;
  const speedInput = $('planning-speed');
  const speedKnots = speedInput && Number(speedInput.value)
    ? Number(speedInput.value) : PLANNER_CONFIG.planningSpeedKnots;
  const etaHours = (typeof distanceKm === 'number' && Number.isFinite(distanceKm))
    ? distanceKm / (speedKnots * KM_PER_NM)
    : null;

  addRow(metricsEl, 'Origin', origin);
  addRow(metricsEl, 'Destination', destination);
  addRow(metricsEl, 'Distance', formatKm(distanceKm));
  addRow(metricsEl, 'Distance (nm)', formatNm(distanceNm));
  addRow(metricsEl, 'Waypoints', waypointCount != null ? String(waypointCount) : '—');
  addRow(metricsEl, 'Planning ETA', etaHours != null
    ? `${humanHours(etaHours)} @ ${speedKnots} kn`
    : 'No canonical distance');

  if (props.reason === 'guide_route') {
    diagEl.hidden = false;
    setText('planner-diagnostic-txt',
      'Guide route: geometry computed from the routing graph and validated ' +
      'against the land snapshot and charted hazards. It is not part of the ' +
      'public catalogue — treat it as a planning candidate, not a charted ' +
      'passage.');
  }
  if (props.reason === 'pilotage_route') {
    diagEl.hidden = false;
    const allMarks = (PLANNER_STATE.pilotageMarks
      && PLANNER_STATE.pilotageMarks.features) || [];
    const routeName = props.src_id === 'Elizabeth Marina'
      ? props.dst_id : props.src_id;
    if (mapInstance) {
      mapInstance.getSource('planner-pilotage-marks').setData({
        type: 'FeatureCollection',
        features: allMarks.filter((f) => f.properties.route === routeName),
      });
    }
    setText('planner-diagnostic-txt',
      'Pilotage route: waypoints follow the published pilotage notes for this ' +
      'reef, not a graph route. It is a planning sketch — the approach marks, ' +
      'tide window and shifting sandbanks need the pilot book and a tidal ' +
      'curve before you use it.');
  }
  if (Array.isArray(props.notes) && props.notes.length) {
    props.notes.forEach((n, i) => addRow(metricsEl, i === 0 ? 'Pilotage' : '', n));
  }

  PLANNER_STATE.feature = Object.assign({}, props, {
    course_deg: bearingDeg(coords[0], coords[coords.length - 1]) });
  if (DEPARTURE.mode === 'auto') applyAutoDeparture(true);
  else refreshPassageCheck();

  // Fit the camera to the canonical geometry.
  if (mapInstance) {
    const bounds = new maplibregl.LngLatBounds();
    coords.forEach((c) => bounds.extend(c));
    if (!bounds.isEmpty()) {
      mapInstance.fitBounds(bounds, {
        padding: 48, maxZoom: 12, duration: 350 });
    }
  }
}

function formatKm(km) {
  return (typeof km === 'number' && Number.isFinite(km))
    ? `${km.toFixed(2)} km` : '—';
}
function formatNm(nm) {
  return (typeof nm === 'number' && Number.isFinite(nm))
    ? `${nm.toFixed(2)} nm` : '—';
}
function humanHours(h) {
  const totalMin = Math.round(h * 60);
  const hh = Math.floor(totalMin / 60);
  const mm = totalMin % 60;
  return `${hh}h ${String(mm).padStart(2, '0')}m`;
}

// ---------------------------------------------------------------------------
// Destination dropdowns (exactly the 11 supported public destinations)
// ---------------------------------------------------------------------------
function fillDestinationSelect(selectEl, destinations, placeholder, selectedName,
                               extras, originName) {
  selectEl.textContent = '';
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = placeholder;
  selectEl.appendChild(ph);
  for (const d of destinations) {
    const opt = document.createElement('option');
    // Route records in the canonical bundle key pairs by the PUBLIC NAME
    // (src_id / dst_id == destination name), so the select value is the name.
    opt.value = d.name;
    opt.textContent = d.name;
    if (d.name === selectedName) opt.selected = true;
    selectEl.appendChild(opt);
  }
  if (Array.isArray(extras) && extras.length) {
    // Group by region, nearest group first. "Nearby" is measured from the
    // current origin (Elizabeth Marina by default) rather than guessed from
    // the region names, so the ordering stays right if the origin moves.
    const originRec = destinations.find((d) => d.name === originName);
    const originPt = originRec && Array.isArray(originRec.display_point)
      ? originRec.display_point : null;
    const nmFrom = (d) => originPt
      ? haversineKm(originPt, [d.lon, d.lat]) / KM_PER_NM : 0;

    const regions = new Map();
    for (const d of extras) {
      const key = d.region || 'Other';
      if (!regions.has(key)) regions.set(key, []);
      regions.get(key).push(d);
    }
    const ordered = [...regions.entries()].map(([region, items]) => {
      items.sort((a, b) => nmFrom(a) - nmFrom(b));
      return { region, items, nearest: originPt ? nmFrom(items[0]) : 0 };
    }).sort((a, b) => a.nearest - b.nearest);

    for (const g of ordered) {
      const group = document.createElement('optgroup');
      group.label = `${g.region} (${g.items.length}) — no validated route`;
      for (const d of g.items) {
        const opt = document.createElement('option');
        opt.value = d.name;
        opt.textContent = originPt
          ? `${d.name} · ${Math.round(nmFrom(d))} nm`
          : d.name;
        opt.dataset.external = '1';
        if (d.local) { opt.dataset.local = '1'; opt.textContent += ' · anchorage'; }
        if (d.name === selectedName) opt.selected = true;
        group.appendChild(opt);
      }
      selectEl.appendChild(group);
    }
  }
  return selectEl.options.length - 1; // number of real destinations
}

function bindPlanner(mapInstance, bundle, external) {
  PLANNER_STATE.bundle = bundle;
  const dep = $('departure-time');
  if (dep) {
    if (!dep.value) dep.value = nextHourLocal();
    dep.addEventListener('change', () => {
      if (DEPARTURE.mode === 'manual') refreshPassageCheck();
    });
  }
  initDepartureMode();
  const originSel = $('planner-origin');
  const destSel = $('planner-destination');
  const supported = [...bundle.destinations].sort((x, y) =>
    x.name.localeCompare(y.name));
  // Drop guide entries that duplicate a routed destination (same harbour, a
  // different name): showing both would offer the same place twice, once with
  // a validated route and once as "no validated route".
  const routedPoints = supported
    .filter((d) => Array.isArray(d.display_point))
    .map((d) => d.display_point);
  // Guide entries that merely duplicate a routed harbour are dropped; local
  // anchorages (Ouaisne Bay) are kept even though they sit in the same bay.
  // Overlay box (2026-12-29, mirrors scripts/overlay_bounds.py selection
  // box): guide destinations inside it are all routed end to end from
  // Elizabeth Marina in the private overlay, so a near-public duplicate
  // (Saint Malo - Vauban vs Saint-Malo, Jersey Marina vs Elizabeth Marina,
  // Sark Moorings vs Sark, ...) is a real destination and must stay listed.
  const OVERLAY_BOX = { latMin: 48.55, latMax: 49.85, lngMin: -3.15, lngMax: -1.4 };
  const inOverlayBox = (d) => d.lat >= OVERLAY_BOX.latMin
    && d.lat <= OVERLAY_BOX.latMax
    && d.lon >= OVERLAY_BOX.lngMin && d.lon <= OVERLAY_BOX.lngMax;
  const extras = (external && Array.isArray(external.destinations))
    ? external.destinations.filter((d) => d.local || inOverlayBox(d) ||
      routedPoints.every((pt) =>
        haversineKm(pt, [d.lon, d.lat]) / KM_PER_NM >= 2))
      .sort((a, b) => a.name.localeCompare(b.name))
    : [];
  bundle.externalDestinations = extras;

  // Initial camera: fit the WHOLE catalogue extent — routed public destinations
  // plus every private guide entry (not just the deduped selection). Without
  // this the planner opens on a Jersey-only view and the overlay's new reaches
  // (Alderney in the north, Saint-Malo/Saint-Cast/Saint-Quay and the Brittany
  // marinas in the south) are off-screen by default. Called once at bind time,
  // before any route rendering; selecting a route re-fits to that route.
  const homeBounds = new maplibregl.LngLatBounds();
  supported.forEach((d) => {
    if (Array.isArray(d.display_point)) homeBounds.extend(d.display_point);
  });
  ((external && external.destinations) || []).forEach((d) => {
    if (Number.isFinite(d.lon) && Number.isFinite(d.lat)) {
      homeBounds.extend([d.lon, d.lat]);
    }
  });
  if (mapInstance && !homeBounds.isEmpty()) {
    mapInstance.fitBounds(homeBounds, { padding: 40, maxZoom: 8 });
  }

  // Starting point is always Elizabeth Marina: it is the home berth for this
  // planner, so it is the default rather than merely first alphabetically.
  fillDestinationSelect(originSel, supported, 'Select origin…',
    'Elizabeth Marina');
  // Default passage: the short hop west along the south coast from the home
  // berth. Ouaisne Bay is the first sheltered anchorage outside St Helier.
  fillDestinationSelect(destSel, supported, 'Select destination…',
    'Ouaisne Bay', extras, 'Elizabeth Marina');
  $('planner-destination-count').textContent = extras.length
    ? `${supported.length} routed destinations · ${extras.length} marina guides`
    : `${supported.length} supported public destinations`;

  const update = () =>
    renderRoute(mapInstance, bundle, originSel.value, destSel.value);
  originSel.addEventListener('change', update);
  destSel.addEventListener('change', update);
  $('planning-speed').addEventListener('input', update);
  update();
}

// ---------------------------------------------------------------------------
// Map + boot
// ---------------------------------------------------------------------------
function hasWebGL2() {
  try {
    const c = document.createElement('canvas');
    return !!c.getContext('webgl2'); // maplibre-gl v6 needs WebGL2, not WebGL1
  } catch (e) {
    return false;
  }
}

function addPlannerMap() {
  map = new maplibregl.Map({
    container: 'planner-map',
    style: PLANNER_CONFIG.basemap.styleUrl,
    // Catalogue-extent default view (2026-12-29 overlay): the planner now
    // reaches Saint-Malo / Saint-Cast / Saint-Quay / Brittany and Alderney, so
    // a Jersey-centred zoom-8 start cut both ends off. This static view is the
    // pre-data fallback; bindPlanner() fits the loaded catalogue itself below.
    center: [-2.28, 49.2],
    zoom: 7,
    attributionControl: false,
  });
  const back = document.createElement('button');
  back.id = 'map-back';
  back.type = 'button';
  back.textContent = '\u2190 Planner';
  back.addEventListener('click', () => setPlannerTab('route'));
  map.getContainer().appendChild(back);
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => { if (map) map.resize(); })
      .observe(map.getContainer());
  }
  map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right');
  map.addControl(new maplibregl.AttributionControl({
    compact: false,
    customAttribution: PLANNER_CONFIG.basemap.attribution,
  }), 'bottom-right');

  map.on('load', () => {
    map.addSource(routeSourceId, {
      type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource(endpointSourceId, {
      type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'planner-route-line', type: 'line', source: routeSourceId,
      paint: { 'line-color': '#1463ff', 'line-width': 4, 'line-opacity': 0.9 },
    });
    map.addLayer({
      id: 'planner-route-waypoints', type: 'circle', source: routeSourceId,
      paint: {
        'circle-radius': 3.5, 'circle-color': '#ffffff',
        'circle-stroke-color': '#1463ff', 'circle-stroke-width': 1.5,
      },
    });
    map.addSource('planner-segments', {
      type: 'geojson', lineMetrics: true,
      data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'planner-segment-line', type: 'line', source: 'planner-segments',
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-gradient': ['interpolate', ['linear'], ['line-progress'],
          0, TRAFFIC_RED, 1, TRAFFIC_RED],
        'line-width': ['interpolate', ['linear'], ['zoom'], 8, 7, 12, 12],
        'line-opacity': 0.95,
      },
    });
    map.addSource('planner-segment-hit', {
      type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'planner-segment-hit', type: 'line', source: 'planner-segment-hit',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#000000',
        'line-width': ['interpolate', ['linear'], ['zoom'], 8, 20, 12, 28],
        'line-opacity': 0,
      },
    });
    map.addSource('planner-pilotage-marks', {
      type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'planner-pilotage-marks-point', type: 'circle',
      source: 'planner-pilotage-marks',
      paint: {
        'circle-radius': ['match', ['get', 'kind'], 'hazard', 3.2, 'buoy', 4, 4.2],
        'circle-color': ['match', ['get', 'kind'],
          'hazard', '#c0392b', 'buoy', '#1f6fb2',
          'landmark', '#1f7a5a', '#6b3fa0'],
        'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.2,
      },
    });
    map.addLayer({
      id: 'planner-pilotage-marks-label', type: 'symbol',
      source: 'planner-pilotage-marks',
      layout: {
        'text-field': ['get', 'name'],
        'text-size': ['match', ['get', 'kind'], 'hazard', 10, 11],
        'text-offset': [0, 0.9],
        'text-anchor': 'top',
        'text-max-width': 10,
      },
      paint: {
        'text-color': ['match', ['get', 'kind'],
          'hazard', '#8a2418', 'buoy', '#144e7d', 'landmark', '#155a43', '#3d1f6b'],
        'text-halo-color': '#ffffff',
        'text-halo-width': 1.4,
      },
    });
    // Regional buoys/beacons/lights/hazards layer (OSM seamarks) — off by default.
    map.addSource('planner-seamarks', {
      type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'planner-seamarks-point', type: 'circle', source: 'planner-seamarks',
      layout: { visibility: 'none' },
      paint: {
        'circle-radius': ['match', ['get', 'kind'], 'hazard', 2.4, 'buoy', 3.2,
          'beacon', 2.8, 'light', 3, 3],
        'circle-color': ['match', ['get', 'kind'],
          'buoy', '#1f6fb2', 'beacon', '#0d7f84', 'light', '#c99700',
          'hazard', '#c0392b', 'anchorage', '#6b3fa0', '#555555'],
        'circle-opacity': 0.9,
        'circle-stroke-color': '#ffffff', 'circle-stroke-width': 0.8,
      },
    });
    map.addLayer({
      id: 'planner-seamarks-label', type: 'symbol', source: 'planner-seamarks',
      minzoom: 11.5,
      filter: ['!=', ['get', 'name'], null],
      layout: {
        visibility: 'none',
        'text-field': ['get', 'name'],
        'text-size': 10, 'text-offset': [0, 0.75], 'text-anchor': 'top',
        'text-max-width': 9,
      },
      paint: {
        'text-color': '#16303f', 'text-halo-color': '#ffffff',
        'text-halo-width': 1.3,
      },
    });
    map.addLayer({
      id: 'planner-endpoints', type: 'circle', source: endpointSourceId,
      paint: {
        'circle-radius': 6, 'circle-color': '#0a7d36',
        'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5,
      },
    });

    // Segment popup: a tap on a strip shows its comfort score and band.
    map.on('click', 'planner-segment-hit', (e) => {
      if (!e.features || !e.features.length) return;
      showSegmentPopup(e.lngLat, e.features[0].properties);
    });
    map.on('mouseenter', 'planner-segment-hit', () => {
      if (map.getCanvas) map.getCanvas().style.cursor = 'pointer';
    });
    map.on('mouseleave', 'planner-segment-hit', () => {
      if (map.getCanvas) map.getCanvas().style.cursor = '';
    });
    // Clicking anywhere outside the map (e.g. in the panel) closes the popup.
    document.addEventListener('click', (ev) => {
      if (!segmentPopup) return;
      const el = ev.target;
      if (el && el.closest && el.closest('#planner-map')) return;
      segmentPopup.remove();
    });

    // Inspection: click a leg / waypoint / endpoint to show canonical metadata.
    map.on('click', 'planner-route-line', (e) => {
      if (!e.features || !e.features.length) return;
      const props = e.features[0].properties;
      showInspection([
        ['Leg', props.pair_id],
        ['State', props.state],
        ['Geometry source', 'Canonical #288 public bundle — read-only'],
      ]);
    });

    // Buoys & hazards: fetch once, toggle from a map button.
    fetch('./data/seamarks.geojson', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((gj) => {
        if (!gj) return;
        window.__plannerSeamarksData = gj;
        const src = map.getSource('planner-seamarks');
        if (src) src.setData(gj);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'planner-seamarks-toggle';
        btn.setAttribute('aria-pressed', 'false');
        btn.textContent = 'Buoys & hazards';
        btn.style.cssText = 'position:absolute;top:56px;left:12px;z-index:6;'
          + 'padding:6px 10px;border-radius:14px;border:1px solid #9db8c9;'
          + 'background:rgba(255,255,255,0.94);color:#16303f;'
          + 'font:600 12px/1 system-ui,sans-serif;cursor:pointer;'
          + 'box-shadow:0 1px 4px rgba(0,0,0,0.18);';
        btn.addEventListener('click', () => {
          const on = btn.getAttribute('aria-pressed') !== 'true';
          btn.setAttribute('aria-pressed', String(on));
          const vis = on ? 'visible' : 'none';
          ['planner-seamarks-point', 'planner-seamarks-label']
            .forEach((id) => map.setLayoutProperty(id, 'visibility', vis));
          btn.style.background = on ? '#16303f' : 'rgba(255,255,255,0.94)';
          btn.style.color = on ? '#ffffff' : '#16303f';
        });
        map.getContainer().appendChild(btn);
      })
      .catch((e) => console.warn('seamarks layer failed', e));

    const mapReady = new CustomEvent('planner-map-ready');
    window.dispatchEvent(mapReady);
  });
  // Small debug/test hook: read the map + open a segment popup from e2e tests.
  window.__plannerDebug = { map, showSegmentPopup, segmentFactors, state: PLANNER_STATE };
  return map;
}

function showInspection(rows) {
  const el = $('planner-inspection');
  el.textContent = '';
  rows.forEach(([label, value]) => addRow('planner-inspection', label, value));
}

async function loadPlannerBundle() {
  const paths = PLANNER_CONFIG.bundle;
  // Conditions is optional/dynamic — a fetch failure must NOT block the
  // planner; it degrades the conditions panel explicitly.
  let conditions = null;
  try {
    const condRes = await fetch(paths.conditions, { cache: 'no-store' });
    if (condRes.ok) conditions = await condRes.json();
  } catch (_e) {
    conditions = null;
  }

  const [routesRes, destRes, hazRes, metaRes] = await Promise.all([
    fetch(paths.routes, { cache: 'no-store' }),
    fetch(paths.destinations, { cache: 'no-store' }),
    fetch(paths.hazards, { cache: 'no-store' }),
    fetch(paths.metadata, { cache: 'no-store' }),
  ]);
  const ok = [routesRes, destRes, hazRes, metaRes].every((r) => r.ok);
  if (!ok) throw new Error('One or more planner bundle files could not be fetched.');
  const bundle = {
    routes: await routesRes.json(),
    destinations: await destRes.json(),
    hazards: await hazRes.json(),
    metadata: await metaRes.json(),
  };
  // Optional private destination export (Digimap marinas). Deliberately absent
  // from the public bundle: a 404 there simply means the group never appears.
  let externalDestinations = null;
  try {
    const extRes = await fetch('./data/destinations-digimap.json',
      { cache: 'no-store' });
    if (extRes.ok) externalDestinations = await extRes.json();
  } catch (_e) {
    externalDestinations = null;
  }
  // Optional per-segment comfort timeline (private, derived from the private
  // route geometries). 404 on the public bundle simply means no colouring.
  let routeSegments = null;
  try {
    const segRes = await fetch(PLANNER_CONFIG.segments, { cache: 'no-store' });
    if (segRes.ok) routeSegments = await segRes.json();
  } catch (_e) {
    routeSegments = null;
  }
  // Optional private tide table (Ports of Jersey, personal use). Absent from
  // the public bundle by licence: a 404 there simply hides the section.
  let tides = null;
  try {
    const tideRes = await fetch('./data/tides-local.json', { cache: 'no-store' });
    if (tideRes.ok) tides = await tideRes.json();
  } catch (_e) {
    tides = null;
  }
  // Optional private routed overlay for the guide destinations. Public
  // deployment 404s here, so its bundle stays exactly the canonical 45 pairs.
  let guideRoutes = null;
  try {
    const gr = await fetch('./data/routes-digimap.json', { cache: 'no-store' });
    if (gr.ok) guideRoutes = await gr.json();
  } catch (_e) {
    guideRoutes = null;
  }
  // Optional pilotage marks (named leading marks for the offshore reefs).
  let pilotageMarks = null;
  try {
    const pm = await fetch('./data/pilotage-marks.geojson', { cache: 'no-store' });
    if (pm.ok) pilotageMarks = await pm.json();
  } catch (_e) {
    pilotageMarks = null;
  }

  const validated = validateBundle(bundle);
  if (guideRoutes && Array.isArray(guideRoutes.features)) {
    validated.routes.features =
      validated.routes.features.concat(guideRoutes.features);
  }
  return { bundle: validated, conditions, externalDestinations, tides,
    routeSegments, pilotageMarks };
}

// Tabs below the route selector: Route / Passage / Conditions / Map. The Map
// tab hides the panel and lets the map fill the viewport (it can be tall on a
// phone, and the old single column was one long scroll).
const PLANNER_TABS = ['route', 'passage', 'conditions', 'map'];

function setPlannerTab(name) {
  const tab = PLANNER_TABS.includes(name) ? name : 'route';
  for (const b of document.querySelectorAll('.tabs [role="tab"]')) {
    const on = b.dataset.tab === tab;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  }
  for (const p of document.querySelectorAll('.tab-pane')) {
    p.hidden = p.dataset.pane !== tab;
  }
  document.body.classList.toggle('map-focus', tab === 'map');
  if (map && map.resize) requestAnimationFrame(() => map.resize());
}

function initPlannerTabs() {
  const tabs = Array.from(document.querySelectorAll('.tabs [role="tab"]'));
  tabs.forEach((b, i) => {
    b.addEventListener('click', () => setPlannerTab(b.dataset.tab));
    b.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const j = (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[j].focus();
      setPlannerTab(tabs[j].dataset.tab);
    });
  });
  setPlannerTab('route');
}

async function start() {
  const errorBox = $('planner-error');
  try {
    const { bundle, conditions, externalDestinations, tides, routeSegments,
      pilotageMarks } = await loadPlannerBundle();
    PLANNER_STATE.segments = routeSegments;
    PLANNER_STATE.pilotageMarks = pilotageMarks;
    updateHeader(bundle);
    renderConditions(conditions);
    renderTides(tides);
    PLANNER_STATE.conditions = conditions;
    PLANNER_STATE.tides = tides;
    // No WebGL2 (headless browsers, locked-down clients): the selectors,
    // passage check and conditions tabs still work without a map — only the
    // Map tab needs the canvas. Say so plainly instead of a dead error page.
    if (!hasWebGL2()) {
      errorBox.hidden = false;
      errorBox.textContent = 'Map rendering unavailable: this browser reports no ' +
        'WebGL2 support. Routes, passage check and conditions still work here; ' +
        'the Map tab is disabled.';
      const mapTab = $('tab-map');
      if (mapTab) { mapTab.disabled = true; mapTab.setAttribute('aria-disabled', 'true'); }
      initPlannerTabs();
      bindPlanner(null, bundle, externalDestinations);
      return;
    }
    const plMap = addPlannerMap();
    initPlannerTabs();
    plMap.on('load', () => {
      bindPlanner(plMap, bundle, externalDestinations);
    });
  } catch (error) {
    errorBox.hidden = false;
    errorBox.textContent = `Weekend planner could not load: ${error.message}`;
    console.error(error);
  }
}

function updateHeader(bundle) {
  const counts = bundle.metadata.counts || {};
  setText('planner-title', 'Route planner — A to B');
  setText('planner-subtitle',
    'Canonical #288 routes over the public bundle — planning aid only');
  setText('planner-meta', `Bundle: ${bundle.metadata.bundle_name || '—'} · ` +
    `${counts.routes ?? '?'} pairs · generated by ` +
    `${bundle.metadata.generator || '—'} v${bundle.metadata.generator_version || '—'} ` +
    `· freshness: ${bundle.metadata.freshness || '—'}. ` +
    'Conditions are separate, refreshable and time-stamped; routes are static.');
}

start();

// LPQ proxy. Holds the Spotify client credentials (Worker secrets
// SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET), does the client-credentials token
// fetch itself, and exposes read-only endpoints to the LPQ app:
//   GET /album/:id          -> Spotify GET /v1/albums/:id   (body passed through)
//   GET /search?q=&limit=   -> Spotify GET /v1/search?type=album
//   GET /mb/albums?title=&artist=&limit=   (or ?ids=a,b,c for up to 25 known albums)
//                           -> MusicBrainz release-group search, trimmed to the
//                              fields LPQ uses (needs no Spotify credentials)
// Only origins listed in ALLOWED_ORIGINS (comma-separated) are served.

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API_BASE = 'https://api.spotify.com/v1';
const UPSTREAM_TIMEOUT_MS = 8000;
const ALBUM_ID_RE = /^[A-Za-z0-9]{10,32}$/;

// Per-isolate token cache. A cold isolate just fetches a fresh token.
let cachedToken = null; // { value, expiresAt }
let tokenInflight = null;

class UpstreamError extends Error {
  constructor(status, body, retryAfter) {
    super(`upstream ${status}`);
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    // The app reads Retry-After to pause its background fetches on a 429.
    'Access-Control-Expose-Headers': 'Retry-After',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(body, status, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}

async function fetchToken(env) {
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) {
    throw new UpstreamError(500, { error: 'worker_not_configured' });
  }
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'Authorization': 'Basic ' + btoa(env.SPOTIFY_CLIENT_ID + ':' + env.SPOTIFY_CLIENT_SECRET),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  if (!res.ok) {
    // Spotify's reason (e.g. "invalid_client") — never contains the credentials.
    let reason = null;
    try { const j = await res.json(); reason = j.error_description || j.error || null; } catch {}
    throw new UpstreamError(res.status === 429 ? 429 : 502, { error: 'spotify_auth_failed', upstreamStatus: res.status, upstreamError: reason }, res.headers.get('Retry-After'));
  }
  const data = await res.json();
  // Refresh 60s early, same margin the app used.
  cachedToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 };
  return cachedToken.value;
}

async function getToken(env, forceRefresh = false) {
  if (!forceRefresh && cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.value;
  if (!tokenInflight) tokenInflight = fetchToken(env).finally(() => { tokenInflight = null; });
  return tokenInflight;
}

// GET a Spotify API path with the cached token; retries once with a fresh
// token if Spotify says the cached one is no longer valid.
async function spotifyGet(env, path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(env, attempt > 0);
    const res = await fetch(API_BASE + path, {
      headers: { 'Authorization': 'Bearer ' + token },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (res.status === 401 && attempt === 0) { cachedToken = null; continue; }
    return res;
  }
}

// ─── MusicBrainz album lookup ──────────────────────────────────────────────────
// MusicBrainz is free for non-commercial use with no key, but asks for a
// descriptive User-Agent and at most one request per second per source address.
// Every LPQ user reaches it through this Worker's shared address, so requests
// are spaced out here, recent answers are remembered, and a "busy" answer (503)
// gets one retry. Core MusicBrainz data (titles, artists, dates) is public domain.
const MB_URL = 'https://musicbrainz.org/ws/2/release-group/';
const MB_USER_AGENT = 'LPQ/1.0 ( https://karlconwaymusic-creator.github.io/shelflife/ )';
const MB_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MB_CACHE_MAX = 200;
const MB_MAX_QUEUE_MS = 8000;
const mbCache = new Map(); // key -> { at, body }
let mbNextSlot = 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function mbWaitTurn(gapMs) {
  const now = Date.now();
  const slot = Math.max(now, mbNextSlot);
  if (slot - now > MB_MAX_QUEUE_MS) return false; // too many waiting: tell the app we're busy
  mbNextSlot = slot + gapMs;
  if (slot > now) await sleep(slot - now);
  return true;
}

const luceneQuote = s => '"' + String(s).replace(/[\\"]/g, '\\$&') + '"';
const isLatin = s => !/[^\u0000-\u024F\u1E00-\u1EFF\u2000-\u206F\s]/.test(s);

// Name to show for a credited artist. Native-script credits (e.g. 吉村弘) are
// swapped for an English alias, or the Latin sort name ("Yoshimura, Hiroshi").
function artistDisplayName(credit) {
  const a = credit.artist || {};
  const credited = credit.name || a.name || '';
  if (isLatin(credited)) return credited;
  const aliases = a.aliases || [];
  const en = aliases.find(x => /^en/i.test(x.locale || '') && x.primary && x.name) || aliases.find(x => /^en/i.test(x.locale || '') && x.name);
  if (en) return en.name;
  const sort = a['sort-name'] || '';
  const m = /^([^,]+), ([^,]+)$/.exec(sort);
  if (m && isLatin(sort)) return `${m[2]} ${m[1]}`;
  return credited;
}

// Other names for a single credited artist, so "Haircut 100" can be recognised as "Haircut One Hundred".
function artistAliases(g) {
  const credits = g['artist-credit'] || [];
  if (credits.length !== 1) return [];
  return (credits[0].artist?.aliases || []).map(x => x.name).filter(n => n && isLatin(n)).slice(0, 10);
}

function normalizeMbGroup(g) {
  const aliases = artistAliases(g);
  const artist = (g['artist-credit'] || []).map(c => artistDisplayName(c) + (c.joinphrase || '')).join('').trim();
  return {
    id: g.id,
    title: g.title,
    artist,
    primaryType: g['primary-type'] || null,
    secondaryTypes: g['secondary-types'] || [],
    date: g['first-release-date'] || null,
    score: typeof g.score === 'number' ? g.score : null,
    ...(aliases.length ? { artistAliases: aliases } : {}),
  };
}

const MB_MAX_IDS = 25;
const MB_ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// What to ask MusicBrainz: { key, query, limit }, or null if the request makes no sense.
function mbQuestion(url) {
  if (url.searchParams.has('ids')) {
    const ids = [...new Set(url.searchParams.get('ids').toLowerCase().split(',').filter(Boolean))].sort();
    if (!ids.length || ids.length > MB_MAX_IDS || !ids.every(id => MB_ID_RE.test(id))) return null;
    return { key: `ids|${ids.join()}`, query: `rgid:(${ids.join(' OR ')})`, limit: ids.length };
  }
  const title = (url.searchParams.get('title') || '').trim();
  const artist = (url.searchParams.get('artist') || '').trim();
  if (!title || title.length > 200 || artist.length > 200) return null;
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '5', 10) || 5, 1), 10);

  return {
    key: `${title.toLowerCase()}|${artist.toLowerCase()}|${limit}`,
    query: `releasegroup:${luceneQuote(title)}` + (artist ? ` AND artist:${luceneQuote(artist)}` : ''),
    limit,
  };
}

async function handleMusicBrainz(url, env, cors) {
  const question = mbQuestion(url);
  if (!question) return json({ error: 'invalid_query' }, 400, cors);
  const { key, query, limit } = question;
  const hit = mbCache.get(key);
  if (hit && Date.now() - hit.at < MB_CACHE_TTL_MS) return json(hit.body, 200, cors);

  const target = `${MB_URL}?${new URLSearchParams({ query, fmt: 'json', limit: String(limit) })}`;
  const gap = Number.isFinite(Number(env.MB_MIN_GAP_MS)) && env.MB_MIN_GAP_MS !== undefined ? Number(env.MB_MIN_GAP_MS) : 1100;
  const retryDelay = env.MB_RETRY_MS !== undefined ? Number(env.MB_RETRY_MS) : 1500;

  // MusicBrainz often answers "busy" (503) when its shared load is high, so try up to
  // three times with a growing pause before giving up.
  let res = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!(await mbWaitTurn(gap))) return json({ error: 'musicbrainz_busy' }, 503, { ...cors, 'Retry-After': '5' });
    try {
      res = await fetch(target, {
        headers: { 'User-Agent': MB_USER_AGENT, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        // Only keep good answers: a plain cacheTtl also kept "busy" ones, so the retries below
        // (and the app's later tries) got the same "busy" back for an hour.
        cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 3600, '300-599': -1 } },
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return json({ error: timedOut ? 'musicbrainz_timeout' : 'musicbrainz_unreachable' }, timedOut ? 504 : 502, cors);
    }
    if ((res.status === 503 || res.status === 429) && attempt < 2) { await sleep(retryDelay * (attempt + 1)); continue; }
    break;
  }
  if (res.status === 503 || res.status === 429) return json({ error: 'musicbrainz_busy' }, 503, { ...cors, 'Retry-After': '5' });
  if (!res.ok) return json({ error: 'musicbrainz_error', upstreamStatus: res.status }, 502, cors);

  let data;
  try { data = await res.json(); } catch { return json({ error: 'musicbrainz_error', upstreamStatus: res.status }, 502, cors); }
  const body = { results: (data['release-groups'] || []).map(normalizeMbGroup) };
  if (mbCache.size >= MB_CACHE_MAX) mbCache.delete(mbCache.keys().next().value);
  mbCache.set(key, { at: Date.now(), body });
  return json(body, 200, cors);
}

async function handle(request, env, origin) {
  const url = new URL(request.url);
  const cors = corsHeaders(origin);
  if (url.pathname === '/mb/albums') return handleMusicBrainz(url, env, cors);
  let path;

  const albumMatch = url.pathname.match(/^\/album\/([^/]+)$/);
  if (albumMatch) {
    if (!ALBUM_ID_RE.test(albumMatch[1])) return json({ error: 'invalid_album_id' }, 400, cors);
    path = `/albums/${albumMatch[1]}`;
  } else if (url.pathname === '/search') {
    const q = (url.searchParams.get('q') || '').trim();
    if (!q || q.length > 200) return json({ error: 'invalid_query' }, 400, cors);
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '10', 10) || 10, 1), 50);
    const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
    path = `/search?${new URLSearchParams({ q, type: 'album', limit: String(limit), offset: String(offset) })}`;
  } else {
    return json({ error: 'not_found' }, 404, cors);
  }

  let res;
  try {
    res = await spotifyGet(env, path);
  } catch (err) {
    if (err instanceof UpstreamError) {
      const extra = err.retryAfter ? { 'Retry-After': err.retryAfter } : {};
      return json(err.body, err.status, { ...cors, ...extra });
    }
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return json({ error: timedOut ? 'spotify_timeout' : 'spotify_unreachable' }, timedOut ? 504 : 502, cors);
  }

  // Pass Spotify's status and body straight through (404s, 429s and all) so
  // the app's existing res.ok / res.status handling behaves as it did before.
  const headers = { 'Content-Type': res.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store', ...cors };
  const retryAfter = res.headers.get('Retry-After');
  if (retryAfter) headers['Retry-After'] = retryAfter;
  return new Response(await res.text(), { status: res.status, headers });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const allowed = origin && allowedOrigins(env).includes(origin);

    if (request.method === 'OPTIONS') {
      return allowed ? new Response(null, { status: 204, headers: corsHeaders(origin) }) : json({ error: 'origin_not_allowed' }, 403);
    }
    if (!allowed) return json({ error: 'origin_not_allowed' }, 403);
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { ...corsHeaders(origin), Allow: 'GET, OPTIONS' });

    try {
      return await handle(request, env, origin);
    } catch (err) {
      console.error('unhandled', err?.message || err);
      return json({ error: 'internal_error' }, 500, corsHeaders(origin));
    }
  },
};

'use strict';

const APP_VERSION = 'v111'; // bump alongside sw.js CACHE and the ?v= query strings in index.html

// ─── State ────────────────────────────────────────────────────────────────────
let albums = [];
let pendingContextId = null;
let currentView = 'shelf';
let physicalSide = sessionStorage.getItem('lpq-physical') === 'got' ? 'got' : 'get'; // which side of Get Physical is showing
const onGotSide = () => currentView === 'vinyl' && physicalSide === 'got';
let fetchedAlbum = null;
let lookupSeq = 0; // monotonic token — a URL lookup only applies if still current when it resolves
let redirectToPre = false; // search flow: user chose "Add to Pre-Releases instead" for a not-yet-out pick
const SEARCH_MIN_CHARS   = 3;
const SEARCH_DEBOUNCE_MS = 350;
const SEARCH_PAGE_SIZE   = 10;   // Spotify rejects larger limits
let linkTimer    = null;         // debounce for a pasted-link lookup
let searchSeq    = 0;            // invalidates searches still in flight
let selectSeq    = 0;            // invalidates a pick still being resolved
let searchTimer  = null;
let searchAbort  = null;
let searchShown  = [];           // results currently rendered, index-aligned with the radios

// Backup import in progress: parsed + sanitised file awaiting Replace / Add (rules live in logic.js).
let pendingImport = null;                   // parsed + sanitised file awaiting Replace / Add

// Photos of owned records (see "Photos of your own copies" below).
let photoDb = null;
const photoUrls = new Map();                // photo id -> address the page can show
let photoForId = null;                      // album waiting for a picture from the camera or gallery

// ─── Settings ─────────────────────────────────────────────────────────────────
let settings = { ...SETTINGS_DEFAULTS };

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('lpq-settings') || 'null');
    if (saved) settings = { ...SETTINGS_DEFAULTS, ...saved };
  } catch {}
}

function saveSettings() {
  localStorage.setItem('lpq-settings', JSON.stringify(settings));
}

// Promote pre-release albums whose release date has now passed (the rules are
// in logic.js: applyPreReleaseRules).
function checkPreReleases() {
  const { changed, promotedIds } = applyPreReleaseRules(albums, settings.shelfSize);
  // Reorder after the loop, never during it — mutating `albums` mid-for...of
  // can skip or revisit elements as indices shift underneath the iterator.
  for (const id of promotedIds) moveAlbumToFront(id);
  if (changed) save();
}

// Move an album to index 0 so it renders first — used when a pre-release
// promotes to the Shelf, so it lands at the top of the feed rather than
// wherever it happened to sit from whenever it was originally added.
function moveAlbumToFront(id) {
  const idx = albums.findIndex(a => a.id === id);
  if (idx > 0) albums.unshift(albums.splice(idx, 1)[0]);
}

// Silently fetch release year/date/artist for albums added before Spotify's
// catalog had them — e.g. a just-announced album added via a plain /album/
// URL 404s the catalog at add time and falls back to oEmbed, which has no
// artist or date at all. Retried here on every boot until the catalog
// catches up. Pre-release albums are skipped — that's backfillPreReleaseMeta().
// Runs with a 300 ms gap between requests to stay well under Spotify's rate limit.
// Record labels are NOT fetched here — Spotify's catalog API returns label:null
// for every album regardless of how well-documented it is (confirmed by direct
// testing), so label lookups go through MusicBrainz instead — see backfillLabels().
async function backfillYears() {
  const needsData = albums.filter(a =>
    a.spotifyUrl &&
    !a.spotifyUrl.includes('/prerelease/') &&
    !a.freeText && // its details come from MusicBrainz now, so don't mix Spotify's back in
    (!a.year || !a.releaseDate || !a.artist)
  );
  if (!needsData.length) return;
  let changed = false;
  for (const a of needsData) {
    let viaApi = false;
    if (!isRateLimited()) { // respect persisted rate-limit window
      await new Promise(r => setTimeout(r, 300)); // pace requests — avoid 429
      try {
        const id = extractAlbumId(a.spotifyUrl);
        if (!id) continue;
        const res = await fetch(`${SPOTIFY_PROXY}/album/${id}`);
        if (res.status === 429) {
          const retryAfter = parseInt(res.headers.get('retry-after') || '7200', 10);
          setRateLimit(Date.now() + retryAfter * 1000);
        } else if (res.ok) {
          viaApi = true;
          if (applyCatalogBackfill(a, await res.json())) changed = true;
        }
      } catch (err) {
        console.warn('[LPQ] backfillYears API lookup failed for', a.title, err);
      }
    }
    // Spotify unavailable (rate-limited / blocked / 404): try MusicBrainz for what's missing.
    if (!viaApi && a.title && (!a.releaseDate || !a.artist)) {
      if (await autoFillFromMusicBrainz(a)) changed = true;
    }
  }
  if (changed) { save(); render(); }
}

// Fill any missing year/date/artist on `a` from a catalog API album response.
// Returns true if anything changed.
function applyCatalogBackfill(a, d) {
  let changed = false;
  // A reissue/pre-save can already have a catalog entry whose release_date is
  // the ORIGINAL recording's, not the upcoming release's (see logic.js).
  const notYetOut = tracksSuggestUnreleased(d.tracks?.items);
  const releaseDate = trustedReleaseDate(d.release_date ?? null, notYetOut);
  if (releaseDate && !a.year)          { a.year = releaseDate.slice(0, 4); changed = true; }
  if (releaseDate && !a.releaseDate)   { a.releaseDate = releaseDate;      changed = true; }
  if (d.artists?.length && !a.artist)  { a.artist = d.artists.map(x => x.name).join(', '); changed = true; }
  return changed;
}

// ─── MusicBrainz (record label lookup) ─────────────────────────────────────────
// Public API, no key required, but rate-limited to ~1 request/second.
// mbThrottle() enforces a minimum gap between calls across the whole app.
let mbLastCall = 0;
async function mbThrottle() {
  const wait = Math.max(0, 1100 - (Date.now() - mbLastCall));
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  mbLastCall = Date.now();
}

async function fetchLabelFromMusicBrainz(artist, title) {
  if (!artist || !title) return '';
  await mbThrottle();
  try {
    const query = `artist:"${artist.replace(/"/g, '')}" AND release:"${title.replace(/"/g, '')}"`;
    const url = `https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(query)}&fmt=json&limit=5`;
    const res = await fetch(url);
    if (!res.ok) return '';
    const d = await res.json();
    const withLabel = (d.releases || []).find(r => r['label-info']?.[0]?.label?.name);
    return withLabel?.['label-info'][0].label.name || '';
  } catch (err) {
    console.warn('[LPQ] MusicBrainz label lookup failed for', title, err);
    return '';
  }
}

// Background pass to backfill labels for albums missing one. Runs after
// backfillYears so artist/title are already populated. One request per
// second via mbThrottle — slow on purpose to respect MusicBrainz's public API.
async function backfillLabels() {
  const needsLabel = albums.filter(a => a.label == null && a.artist && a.title);
  if (!needsLabel.length) return;
  let changed = false;
  for (const a of needsLabel) {
    a.label = await fetchLabelFromMusicBrainz(a.artist, a.title); // '' if no match
    changed = true;
    save(); // save incrementally so progress isn't lost if interrupted
    if (pendingContextId === a.id) $ctxArtist.textContent = buildCtxSub(a);
  }
  if (changed) render();
}

// Spotify's catalog frequently lists reissues under a modified title —
// "Pelican West Plus", "Pelican West - 40th Anniversary" — while Wikipedia
// covers the original release under the plain title. Strip common edition/
// reissue markers so the intitle: match below has a chance of hitting.
function cleanAlbumTitleForWiki(title) {
  let t = title;
  t = t.replace(/\s*[([][^)\]]*\b(remaster(ed)?|deluxe|expanded|anniversary|edition|bonus\s*track|live|reissue|special|version)\b[^)\]]*[)\]]\s*$/i, '');
  t = t.replace(/\s*[-–—]\s*(\d+(st|nd|rd|th)?\s+anniversary.*|remaster(ed)?.*|deluxe.*|reissue.*|special.*|expanded.*|live.*)$/i, '');
  t = t.replace(/\s+(plus|remastered|reissue)$/i, '');
  return t.trim() || title; // never end up with an empty string
}

// ─── Wikipedia ─────────────────────────────────────────────────────────────────
// Two relevance constraints, both required:
//  - intitle:"TITLE"              the article's own title must contain the
//                                  (cleaned) album title — plain-text search
//                                  on title+artist alone ranks by loose word
//                                  overlap and can top-rank an unrelated page
//                                  (e.g. "Womack Sisters" surfacing actress
//                                  Samantha Womack purely because her bio
//                                  mentions "Womack")
//  - hastemplate:"Infobox album"  the page must be structured as an album
//                                  article, not a biography/song/other topic
// Artist is kept as an unquoted term (not required in the title) purely to
// disambiguate common one-word titles like "Blonde" — dropping it entirely
// caused Frank Ocean's Blonde to lose to "Legally Blonde 2".
// No match under both constraints correctly returns null (e.g. a genuinely
// non-existent article) rather than confidently linking a wrong page.
// Verified against 10 known albums, 2 real user-reported mismatches
// (Pelican West, The Womack Sisters), and a real reissue-title miss
// ("Pelican West Plus" / "Pelican West - 40th Anniversary" not matching
// Wikipedia's plain "Pelican West") — all fixed with no regressions.
async function findWikipediaUrl(a) {
  const title = cleanAlbumTitleForWiki(a.title);
  const query = `intitle:"${title}" ${a.artist} hastemplate:"Infobox album"`;
  const url = 'https://en.wikipedia.org/w/api.php?action=query&list=search' +
    `&srsearch=${encodeURIComponent(query)}&format=json&origin=*`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const d = await res.json();
  const top = d.query?.search?.[0];
  if (!top) return null;
  return 'https://en.wikipedia.org/wiki/' + encodeURIComponent(top.title.replace(/ /g, '_'));
}

function applySettingsUI() {
  $settingArchive.checked    = settings.archiveOnRemove;
  $settingShelfSize.value    = settings.shelfSize;
  $shelfSizeVal.textContent  = settings.shelfSize;
  $settingShopUrl.value      = settings.shopUrl;
  const isList = settings.archiveView === 'list';
  $settingArchiveViewMosaic.setAttribute('aria-pressed', String(!isList));
  $settingArchiveViewList.setAttribute('aria-pressed', String(isList));
  const isCD = settings.preferredFormat === 'CD';
  $settingFormatVinyl.setAttribute('aria-pressed', String(!isCD));
  $settingFormatCD.setAttribute('aria-pressed', String(isCD));
  const preferredFormat = settings.preferredFormat || SETTINGS_DEFAULTS.preferredFormat;
  if ($vinylEmptySub) $vinylEmptySub.textContent = `Tap an album's artwork to shop for ${preferredFormat}`;
  const $version = document.getElementById('appVersion');
  if ($version) $version.textContent = 'LPQ ' + APP_VERSION;
  renderBackupStatus();
}

// ─── Spotify ──────────────────────────────────────────────────────────────────
// Spotify catalog calls go through the lpq-spotify Cloudflare Worker, which
// holds the client credentials. Same response bodies/status codes as Spotify's
// GET /v1/albums/:id, so callers handle them exactly as before.
const SPOTIFY_PROXY = 'https://lpq-spotify.karlconwaymusic.workers.dev';

// ─── Album details from MusicBrainz ────────────────────────────────────────────
// Spotify's official data has no artist or date for albums it hasn't released
// (and its public pages must not be read by a program), so for those the artist
// and date come from MusicBrainz via the Worker: a search by title, matched
// conservatively (see chooseAlbumDetails in logic.js). Answers are kept in this
// browser for a day so a repeat lookup costs nothing.
const MB_CLIENT_CACHE_KEY = 'lpq-mb-cache';
const MB_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;

function mbCacheRead() {
  try { return JSON.parse(localStorage.getItem(MB_CLIENT_CACHE_KEY) || '{}'); } catch { return {}; }
}
function mbCacheWrite(cache) {
  const keys = Object.keys(cache);
  if (keys.length > 60) for (const k of keys.sort((x, y) => cache[x].at - cache[y].at).slice(0, keys.length - 60)) delete cache[k];
  try { localStorage.setItem(MB_CLIENT_CACHE_KEY, JSON.stringify(cache)); } catch {}
}

// Candidates for a title (and artist, if known). Returns null if MusicBrainz couldn't be reached.
async function searchMusicBrainz(title, artist = '') {
  const key = normAlbumKey(title) + '|' + normAlbumKey(artist);
  const cache = mbCacheRead();
  if (cache[key] && Date.now() - cache[key].at < MB_CLIENT_TTL_MS) return cache[key].results;
  try {
    const res = await fetch(`${SPOTIFY_PROXY}/mb/albums?` + new URLSearchParams({ title, artist, limit: '10' }), { signal: AbortSignal.timeout(15000) });
    if (res.status === 400) return []; // can't be looked up (e.g. a very long title), so trying again won't help
    if (!res.ok) return null;
    const results = (await res.json()).results || [];
    cache[key] = { at: Date.now(), results };
    mbCacheWrite(cache);
    return results;
  } catch (err) {
    console.log('[LPQ] MusicBrainz lookup failed:', err?.message || err);
    return null;
  }
}

// What MusicBrainz says about an album: { status: 'match'|'choose'|'none'|'error', pick?, choices? }
async function lookupAlbumDetails(title, artist, expectUnreleased) {
  const candidates = await searchMusicBrainz(title, artist);
  if (candidates === null) return { status: 'error' };
  return chooseAlbumDetails(title, artist, candidates, { expectUnreleased });
}

// Quietly fill an album's missing artist/date when there is exactly one sensible match.
async function autoFillFromMusicBrainz(a) {
  const r = await lookupAlbumDetails(a.title, a.artist || '', !!a.preRelease);
  return r.status === 'match' ? fillMissingDetails(a, r.pick) : false;
}

// ─── Free covers ─────────────────────────────────────────────────────────────────
// Swaps Spotify's artwork for a Cover Art Archive cover, and its artist, title and date for
// MusicBrainz's, once an album has left the Shelf
// (rules in logic.js). Waits for a tap on Start in Settings, then works in the background a
// few albums at a time while LPQ is open, and carries on for albums that leave the Shelf later.
const COVER_SWAP_KEY = 'lpq-cover-swap';
const COVER_RULES_KEY = 'lpq-cover-rules';
const COVER_RULES = '2'; // raise when the matching improves, so "not found" albums are looked up again
const COVER_BATCH = 10;
const TEXT_BATCH = 25; // the most the Worker accepts in one go
const textNotFound = new Set(); // IDs MusicBrainz no longer has; not asked for again until LPQ reopens
const COVER_TICK_MS = 60 * 1000;
const COVER_BUSY_PAUSE_MS = 3 * 60 * 1000;
const coverBusyAt = new Map(); // album id → when MusicBrainz last didn't answer, so others go first
let coverSwapRunning = false;
let coverPausedUntil = 0;
const coverSwapOn = () => localStorage.getItem(COVER_SWAP_KEY) === 'on';

// Load the cover before using it, so an album never ends up with a broken picture.
function imageLoads(url) {
  return new Promise(resolve => {
    const img = new Image();
    const done = ok => { clearTimeout(timer); img.onload = img.onerror = null; resolve(ok); };
    const timer = setTimeout(() => done(false), 20000);
    img.onload = () => done(true);
    img.onerror = () => done(false);
    img.src = url;
  });
}

// { status: 'found', url, pick } | { status: 'noMatch' | 'noImage' | 'busy' }
async function findFreeCover(a) {
  let r = { status: 'none' };
  for (const q of coverQueries(a.title, a.artist)) {
    const candidates = await searchMusicBrainz(q.title, q.artist);
    if (candidates === null) return { status: 'busy' };
    r = chooseCoverMatch(a.title, a.artist, (a.releaseDate || a.year || '').slice(0, 4), candidates);
    if (r.status !== 'none') break;
  }
  const url = r.status === 'match' ? freeCoverUrl(r.pick.id) : null;
  if (!url) return { status: 'noMatch' };
  return (await imageLoads(url)) ? { status: 'found', url, pick: r.pick } : { status: 'noImage' };
}

// Change the picture where it is on screen, without redrawing the lists (which would lose the scroll position).
function showNewCover(a) {
  const cells = [...$archiveGrid.children, ...$vinylList.children, ...$gotGrid.children].filter(el => el.dataset.id === a.id);
  if (cells.some(el => !el.querySelector('img'))) { renderArchive(); renderVinyl(); return; }
  for (const el of cells) el.querySelector('img').src = a.art;
}

// The same for the words. A row's heading for screen readers changes too.
function showNewDetails(a) {
  for (const el of [...$archiveGrid.children, ...$vinylList.children, ...$gotGrid.children].filter(el => el.dataset.id === a.id)) {
    const inArchive = el.parentElement === $archiveGrid, inGot = el.parentElement === $gotGrid;
    el.setAttribute('aria-label', `${a.title} by ${a.artist}${inArchive ? ', archived' : inGot ? `, ${gotText(a)}` : ''}`);
    const meta = el.querySelector(inArchive ? '.archive-row-meta' : inGot ? '.got-meta' : '.vinyl-meta'); // none in the mosaic
    if (meta) meta.innerHTML = inArchive ? archiveMetaHtml(a) : inGot ? gotMetaHtml(a) : vinylMetaHtml(a);
  }
  if (pendingContextId === a.id) { $ctxTitle.textContent = a.title; $ctxArtist.textContent = buildCtxSub(a); }
}

// Up to 25 albums per question, as their MusicBrainz IDs are known from their covers.
async function runTextSwap() {
  for (;;) {
    const ids = [...new Set(textsDue(albums).map(freeCoverId))].filter(id => !textNotFound.has(id)).slice(0, TEXT_BATCH);
    if (!ids.length || !coverSwapOn()) return;
    let results;
    try {
      const res = await fetch(`${SPOTIFY_PROXY}/mb/albums?` + new URLSearchParams({ ids: ids.join() }), { signal: AbortSignal.timeout(20000) });
      if (!res.ok) return; // busy: the next round tries again
      results = (await res.json()).results || [];
    } catch { return; }
    if (!coverSwapOn()) return;
    const byId = new Map(results.map(r => [r.id, r]));
    for (const a of textsDue(albums)) { // looked up afresh: some may have been restored or deleted meanwhile
      const id = freeCoverId(a);
      if (ids.includes(id) && applyFreeText(a, byId.get(id))) showNewDetails(a);
    }
    const left = new Set(textsDue(albums).map(freeCoverId));
    ids.filter(id => left.has(id)).forEach(id => textNotFound.add(id));
    save();
    renderCoverSwap();
    await new Promise(res => setTimeout(res, 1200));
  }
}

async function runCoverSwap() {
  if (coverSwapRunning || !coverSwapOn() || document.hidden || !navigator.onLine || Date.now() < coverPausedUntil) return;
  if (!coversDue(albums).length && !textsDue(albums).some(a => !textNotFound.has(freeCoverId(a)))) return;
  coverSwapRunning = true;
  let busyInARow = 0;
  try {
    await runTextSwap();
    const batch = coversDue(albums).sort((x, y) => (coverBusyAt.get(x.id) || 0) - (coverBusyAt.get(y.id) || 0)).slice(0, COVER_BATCH);
    for (const { id, title } of batch) {
      if (!coverSwapOn()) break;
      const before = albums.find(x => x.id === id);
      if (!hasLeftShelf(before)) continue;
      const r = await findFreeCover(before);
      const a = albums.find(x => x.id === id); // it may have been restored, deleted or replaced meanwhile
      if (!coverSwapOn()) break;
      if (!hasLeftShelf(a) || a.title !== title) continue;
      if (r.status === 'busy') {
        coverBusyAt.set(id, Date.now());
        if (++busyInARow >= 3) { coverPausedUntil = Date.now() + COVER_BUSY_PAUSE_MS; break; }
      } else {
        busyInARow = 0;
        if (r.status === 'found') { a.art = r.url; delete a.coverRetryAt; showNewCover(a); if (applyFreeText(a, r.pick)) showNewDetails(a); }
        else a.coverRetryAt = Date.now() + (r.status === 'noMatch' ? COVER_RETRY_NO_MATCH_MS : COVER_RETRY_NO_IMAGE_MS);
        save();
      }
      renderCoverSwap();
      await new Promise(res => setTimeout(res, 1200)); // MusicBrainz asks for about one request a second
    }
  } catch (err) {
    console.warn('[LPQ] cover swap stopped:', err);
  } finally {
    coverSwapRunning = false;
    renderCoverSwap();
  }
}

function renderCoverSwap() {
  const on = coverSwapOn();
  const { total, swapped, unmatched, waiting, texts } = coverProgress(albums);
  document.getElementById('coverSwapBtn').textContent = on ? 'Pause' : 'Start swapping';
  let text = total ? `${swapped} of ${total} covers swapped` : 'No albums to swap yet';
  if (unmatched.length) text += ` · ${unmatched.length} not found`;
  if (on && waiting) text += Date.now() < coverPausedUntil ? ' · MusicBrainz is busy, trying again in a few minutes' : ` · ${waiting} to go`;
  if (swapped) text += ` · details switched for ${texts}`;
  document.getElementById('coverSwapStatus').textContent = text;
  const $missed = document.getElementById('coverSwapMissed');
  $missed.hidden = !unmatched.length;
  document.getElementById('coverSwapMissedList').textContent = unmatched.map(a => `${a.title} – ${a.artist || 'Unknown artist'}`).join('\n');
}

function bindCoverSwap() {
  localStorage.removeItem('lpq-cover-trial'); // left over from the trial
  if (localStorage.getItem(COVER_RULES_KEY) !== COVER_RULES) {
    for (const a of albums) delete a.coverRetryAt;
    save();
    localStorage.setItem(COVER_RULES_KEY, COVER_RULES);
  }
  document.getElementById('coverSwapBtn').addEventListener('click', () => {
    if (coverSwapOn()) localStorage.removeItem(COVER_SWAP_KEY);
    else { localStorage.setItem(COVER_SWAP_KEY, 'on'); coverPausedUntil = 0; }
    renderCoverSwap();
    runCoverSwap();
  });
  renderCoverSwap();
  setTimeout(runCoverSwap, 5000);
  setInterval(() => { renderCoverSwap(); runCoverSwap(); }, COVER_TICK_MS);
}

// ─── Spotify album lookup ─────────────────────────────────────────────────────
// Spotify catalog calls go through the lpq-spotify Cloudflare Worker, which
// holds the client credentials (and also serves the MusicBrainz lookup above).
// Same response bodies/status codes as Spotify's GET /v1/albums/:id, so callers
// handle them exactly as before.
// Turn a catalog API album response into the shape fetchSpotifyAlbum returns.
// An album whose tracks are still locked is flagged notYetOut and a past
// release_date on it (a reissue's original date) is not believed.
function catalogToResult(d) {
  const notYetOut = tracksSuggestUnreleased(d.tracks?.items);
  const releaseDate = trustedReleaseDate(d.release_date ?? null, notYetOut);
  return {
    title:       d.name,
    artist:      d.artists.map(a => a.name).join(', '),
    art:         d.images[0]?.url ?? null,
    spotifyUrl:  d.external_urls.spotify,
    year:        releaseDate ? releaseDate.slice(0, 4) : null,
    releaseDate: releaseDate,
    label:       d.label ?? null,
    notYetOut,
    partialLookup: notYetOut && !releaseDate, // date unknown: the person may need to supply it
  };
}

async function fetchSpotifyAlbum(albumId, rawUrl) {
  const cleanUrl = rawUrl.split('?')[0];
  const oembed = () => fetch('https://open.spotify.com/oembed?url=' + encodeURIComponent(rawUrl))
    .then(r => (r.ok ? r.json() : null)).catch(() => null);

  // /prerelease/ IDs are never in the catalog (always 404), so go straight to
  // Spotify's official oEmbed service, which gives the title and artwork only.
  // The artist and date come from MusicBrainz afterwards (see resolveDetails).
  if (rawUrl.includes('/prerelease/')) {
    const oe = await oembed();
    if (!oe?.title) throw new Error('Album not found');
    return {
      title:         oe.title,
      artist:        oe.author_name || '',
      art:           oe.thumbnail_url ?? null,
      spotifyUrl:    cleanUrl,
      year:          null,
      releaseDate:   null,
      label:         null,
      notYetOut:     true,
      partialLookup: true, // artist/date still to be found
    };
  }

  // Try the catalog API first — gives high-res art and full metadata
  try {
    const res = await fetch(`${SPOTIFY_PROXY}/album/${albumId}`);
    if (res.ok) return catalogToResult(await res.json());
    console.warn('[LPQ] catalog lookup failed:', res.status, albumId);
  } catch (err) {
    console.warn('[LPQ] catalog lookup error:', err?.message || err);
  }

  // Catalog unreachable or album not in it yet: oEmbed (title + artwork only).
  const oe = await oembed();
  if (!oe) throw new Error('Album not found');
  return {
    title:         oe.title,
    artist:        oe.author_name || '',
    art:           oe.thumbnail_url ?? null,
    spotifyUrl:    cleanUrl,
    year:          null,
    releaseDate:   null,
    label:         null,
    partialLookup: true, // artist/date still to be found
  };
}

// After a Spotify lookup that came back without an artist or date, ask
// MusicBrainz. Mutates `data` when there is one clear match. Returns the
// MusicBrainz verdict so callers can offer choices when there are several.
async function resolveDetails(data) {
  if (data.artist && data.releaseDate) return { status: 'complete' };
  const expectUnreleased = !!data.notYetOut || isPreReleaseResult(data);
  const r = await lookupAlbumDetails(data.title, data.artist || '', expectUnreleased);
  if (r.status === 'match') {
    if (!data.artist && r.pick.artist) data.artist = r.pick.artist;
    const date = usableReleaseDate(r.pick.date);
    if (!data.releaseDate && date) { data.releaseDate = date; data.year = data.year || date.slice(0, 4); }
    data.partialLookup = !(data.artist && data.releaseDate);
  }
  return r;
}

// When MusicBrainz was too busy at the moment of adding, try again a little later
// while the app is still open (20 s, 1 min, 3 min) and fill the details in quietly.
// (The same lookup also runs each time the app opens — see backfillPreReleaseMeta.)
let DETAIL_RETRY_DELAYS = [20000, 60000, 180000];
function retryDetailsLater(id, n = 0) {
  if (n >= DETAIL_RETRY_DELAYS.length) return;
  setTimeout(async () => {
    const a = albums.find(x => x.id === id);
    if (!a || (a.artist && (a.releaseDate || !a.preRelease))) return; // gone, or already complete
    const r = await lookupAlbumDetails(a.title, a.artist || '', !!a.preRelease);
    if (r.status === 'match' && fillMissingDetails(a, r.pick)) {
      save();
      checkPreReleases();
      render();
      showToast(`Found details for ${a.title}`);
    } else if (r.status === 'error') {
      retryDetailsLater(id, n + 1);
    }
  }, DETAIL_RETRY_DELAYS[n]);
}

// Pre-releases and not-yet-out albums that are missing their artist or date:
// try MusicBrainz once per app open and fill in what is clearly right. Never
// overwrites anything already there. Label is fetched in the same pass (the
// separately-scheduled backfillLabels() has already taken its snapshot by now).
async function backfillPreReleaseMeta() {
  const needs = albums.filter(a => a.preRelease && a.title && (!a.artist || !a.releaseDate));
  for (const a of needs) {
    let changed = await autoFillFromMusicBrainz(a);
    if (a.label == null && a.artist && a.title) {
      a.label = await fetchLabelFromMusicBrainz(a.artist, a.title); // '' if no match
      changed = true;
    }
    if (changed) { save(); render(); }
  }
}

// ─── DOM ──────────────────────────────────────────────────────────────────────
const $shelf         = document.getElementById('shelf');
const $empty         = document.getElementById('emptyState');
const $vinylList     = document.getElementById('vinylList');
const $vinylEmpty    = document.getElementById('vinylEmpty');
const $vinylEmptySub = document.getElementById('vinylEmptySub');
const $gotGrid       = document.getElementById('gotGrid');
const $gotEmpty      = document.getElementById('gotEmpty');
const $gotHint       = document.getElementById('gotHint');
const $sideGet       = document.getElementById('sideGet');
const $sideGot       = document.getElementById('sideGot');
const $archiveGrid   = document.getElementById('archiveGrid');
const $archiveEmpty  = document.getElementById('archiveEmpty');
const $modal         = document.getElementById('modal');
const $overlay       = document.getElementById('overlay');
const $addBtn        = document.getElementById('addBtn');
const $closeBtn      = document.getElementById('closeModal');
const $form          = document.getElementById('albumForm');
const $fetchLoading  = document.getElementById('fetchLoading');
const $fetchError    = document.getElementById('fetchError');
const $albumPreview  = document.getElementById('albumPreview');
const $previewArt    = document.getElementById('previewArt');
const $previewTitle  = document.getElementById('previewTitle');
const $previewArtist = document.getElementById('previewArtist');
const $artistField        = document.getElementById('artistField');
const $artistInput        = document.getElementById('artistInput');
const $releaseDateField   = document.getElementById('releaseDateField');
const $releaseDateInput   = document.getElementById('releaseDateInput');
const $submitBtn     = document.getElementById('submitBtn');
const $searchInput   = document.getElementById('searchInput');
const $searchHint    = document.getElementById('searchHint');
const $searchStatus  = document.getElementById('searchStatus');
const $searchSpinner = document.getElementById('searchSpinner');
const $searchStatusText = document.getElementById('searchStatusText');
const $searchRetry   = document.getElementById('searchRetry');
const $searchResults = document.getElementById('searchResults');
const $preOffer      = document.getElementById('preOffer');
const $preOfferText  = document.getElementById('preOfferText');
const $preOfferBtn   = document.getElementById('preOfferBtn');
const $searchPreNote = document.getElementById('searchPreNote');
const $settingArchive   = document.getElementById('settingArchive');
const $settingShelfSize = document.getElementById('settingShelfSize');
const $shelfSizeVal     = document.getElementById('shelfSizeVal');
const $settingShopUrl   = document.getElementById('settingShopUrl');
const $settingArchiveViewMosaic = document.getElementById('settingArchiveViewMosaic');
const $settingArchiveViewList   = document.getElementById('settingArchiveViewList');
const $settingFormatVinyl = document.getElementById('settingFormatVinyl');
const $settingFormatCD    = document.getElementById('settingFormatCD');
const $preReleaseGrid  = document.getElementById('preReleaseGrid');
const $preReleaseEmpty = document.getElementById('preReleaseEmpty');
const $contextMenu   = document.getElementById('contextMenu');
const $ctxArtImg     = document.getElementById('contextArtImg');
const $ctxNoArt      = document.getElementById('contextNoArt');
const $ctxTitle      = document.getElementById('contextTitle');
const $ctxArtist     = document.getElementById('contextArtist');
const $ctxWiki       = document.getElementById('ctxWiki');
const $ctxBuy        = document.getElementById('ctxBuy');
const $ctxVinted     = document.getElementById('ctxVinted');
const $ctxEdit       = document.getElementById('ctxEdit');
const $ctxSpotify    = document.getElementById('ctxSpotify');
const $fetchLoadingText = document.getElementById('fetchLoadingText');
const $detailSuggestions = document.getElementById('detailSuggestions');
const $editSheet     = document.getElementById('editSheet');
const $editForm      = document.getElementById('editForm');
const $editClose     = document.getElementById('editClose');
const $editAlbumName = document.getElementById('editAlbumName');
const $editSuggestWrap = document.getElementById('editSuggestWrap');
const $editSuggestions = document.getElementById('editSuggestions');
const $editArtist    = document.getElementById('editArtist');
const $editDate      = document.getElementById('editDate');
const $editFind      = document.getElementById('editFind');
const $editStatus    = document.getElementById('editStatus');
const $ctxShelfAge   = document.getElementById('contextShelfAge');
const $ctxGot        = document.getElementById('ctxGot');
const $ctxGotFormat  = document.getElementById('ctxGotFormat');
const $ctxGotFormatLbl = document.getElementById('ctxGotFormatLabel');
const $photoView     = document.getElementById('photoView');
const $photoImg      = document.getElementById('photoImg');
const $ctxPhotoTake  = document.getElementById('ctxPhotoTake');
const $ctxPhotoPick  = document.getElementById('ctxPhotoPick');
const $ctxPhotoClear = document.getElementById('ctxPhotoClear');
const $ctxGotBack    = document.getElementById('ctxGotBack');
const $ctxGotRemove  = document.getElementById('ctxGotRemove');
const $ctxVinyl      = document.getElementById('ctxVinyl');
const $ctxVinylLbl   = document.getElementById('ctxVinylLabel');
const $ctxMoveToShelf = document.getElementById('ctxMoveToShelf');
const $ctxArchive    = document.getElementById('ctxArchive');
const $ctxRemove     = document.getElementById('ctxRemove');
const $ctxRestore    = document.getElementById('ctxRestore');
const $ctxRestoreLbl = document.getElementById('ctxRestoreLabel');
const $ctxRestoreLogo = document.getElementById('ctxRestoreLogo');
const $ctxDelete     = document.getElementById('ctxDelete');
const $ctxRemoveLbl  = document.getElementById('ctxRemoveLabel');

// ─── Boot ─────────────────────────────────────────────────────────────────────
(function init() {
  loadSettings();

  try {
    const legacy = localStorage.getItem('shelflife');
    if (legacy !== null) {
      localStorage.setItem('lpq', legacy);
      localStorage.removeItem('shelflife');
    }
    albums = JSON.parse(localStorage.getItem('lpq') || '[]');
  } catch { albums = []; }

  // One-time migration: every existing label was sourced from Spotify, which
  // always returns null — reset to null so MusicBrainz gets a first real attempt.
  // Guarded so it only runs once; otherwise it would wipe freshly-fetched
  // MusicBrainz labels on every subsequent app load.
  if (!localStorage.getItem('lpq-mb-migrated')) {
    for (const a of albums) a.label = null;
    save();
    localStorage.setItem('lpq-mb-migrated', '1');
  }

  // Auto-heal a stale rate-limit window left over from earlier testing/usage —
  // real Spotify 429s are short-lived; anything still blocking >30 min later
  // is almost certainly stuck state, so clear it rather than silently stalling.
  const rl = getRateLimit();
  if (rl && rl - Date.now() > 30 * 60 * 1000) {
    console.warn('[LPQ] Clearing stale rate-limit window (was blocking for', Math.ceil((rl - Date.now()) / 60000), 'more minutes)');
    localStorage.removeItem('lpq-rl');
  }

  cleanSpotifyArtistSuffix();
  checkPreReleases();
  render();
  bindEvents();
  applySettingsUI();
  backfillYears();
  backfillLabels();
  backfillPreReleaseMeta().then(() => { checkPreReleases(); render(); }); // fresh date may trigger promotion

  // Restore the last active tab so a refresh doesn't bounce the user to shelf
  const savedView = sessionStorage.getItem('lpq-view');
  const validViews = ['shelf', 'prerelease', 'vinyl', 'archive', 'settings'];
  if (savedView && validViews.includes(savedView)) switchView(savedView);

  // Ask the browser to protect this storage from being cleared when space is tight.
  navigator.storage?.persist?.().catch(() => {});
  loadPhotos();

  // Handle an album shared in from Spotify via the Android share sheet
  const openedViaShare = ['url', 'text', 'title'].some(k => new URLSearchParams(window.location.search).has(k));
  handleShareTarget();
  maybeNudgeBackup(openedViaShare);

  // SW registration and update logic lives in the inline script in index.html
  // so it always runs from the network-fresh HTML regardless of cached app.js.
})();

// ─── Share target ─────────────────────────────────────────────────────────────
// Android share sheet → LPQ. manifest.json declares a GET share_target, so
// Spotify's "Share" lands here with the album URL in ?url= / ?text= / ?title=.
// Spotify usually puts the link inside `text` alongside a blurb, so scan all
// three params for the first Spotify album/prerelease URL.
function extractSharedSpotifyUrl(params) {
  const re = /https?:\/\/open\.spotify\.com\/(?:intl-[a-z]+\/)?(?:album|prerelease)\/[A-Za-z0-9]+[^\s]*/i;
  for (const key of ['url', 'text', 'title']) {
    const m = (params.get(key) || '').match(re);
    if (m) return m[0];
  }
  return null;
}

// Capture the shared link and hand off to processPendingShare(). The link is
// persisted to sessionStorage *before* any async work: a service-worker update
// can reload the page mid-lookup, and by then the query params are long gone,
// which would silently lose the share.
function handleShareTarget() {
  const params = new URLSearchParams(window.location.search);
  if (params.has('url') || params.has('text') || params.has('title')) {
    const sharedUrl = extractSharedSpotifyUrl(params);
    // Kept for Settings → Lookup Diagnostics: what Spotify actually sent.
    try {
      localStorage.setItem('lpq-last-share', JSON.stringify({
        at: new Date().toISOString(),
        params: Object.fromEntries(params),
        extracted: sharedUrl,
      }));
    } catch {}
    window.history.replaceState(null, '', window.location.pathname); // no re-add on refresh
    if (!sharedUrl) { showToast('No Spotify album link found in that share'); return; }
    sessionStorage.setItem('lpq-share', JSON.stringify({ url: sharedUrl, at: Date.now() }));
  }
  // Run once the page has settled — a lookup fired mid-load can stall on the
  // network, and waiting also lets any pending SW reload happen first.
  if (document.readyState === 'complete') processPendingShare();
  else window.addEventListener('load', processPendingShare, { once: true });
}

async function processPendingShare() {
  let pending = null;
  try { pending = JSON.parse(sessionStorage.getItem('lpq-share') || 'null'); } catch {}
  if (!pending?.url) return;
  // Don't resurrect an old share on some unrelated later load
  if (Date.now() - (pending.at || 0) > 2 * 60 * 1000) {
    sessionStorage.removeItem('lpq-share');
    return;
  }
  const sharedUrl = pending.url;
  const done = () => sessionStorage.removeItem('lpq-share'); // only on a terminal outcome

  const albumId = extractAlbumId(sharedUrl);
  if (!albumId) { done(); showToast('Couldn\'t read that Spotify link'); return; }

  // Already in the collection? Just take the user to it rather than duplicating.
  const existing = albums.find(a => a.spotifyUrl && extractAlbumId(a.spotifyUrl) === albumId);
  if (existing) {
    done();
    const where = existing.archived ? 'archive' : existing.preRelease ? 'prerelease'
                : existing.detached ? 'vinyl' : 'shelf';
    switchView(where);
    showToast(`${existing.title} is already in your ${where === 'prerelease' ? 'pre-releases' : where}`);
    return;
  }

  showToast('Looking up album…');
  let data;
  try {
    // Bound the lookup — without this a stalled request leaves the user staring
    // at "Looking up album…" forever with no album and no error.
    data = await Promise.race([
      fetchSpotifyAlbum(albumId, sharedUrl),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 30000)),
    ]);
  } catch (err) {
    done();
    console.warn('[LPQ] shared album lookup failed:', err);
    showToast(err?.message === 'timeout'
      ? 'Album lookup timed out — try adding it with +'
      : 'Couldn\'t find that album on Spotify');
    return;
  }
  done();

  // Missing the artist or date (e.g. a pre-release)? Ask MusicBrainz before adding.
  let verdict = { status: 'complete' };
  if (!data.artist || (isPreReleaseResult(data) && !data.releaseDate)) {
    showToast('Finding artist and date…');
    verdict = await resolveDetails(data).catch(() => ({ status: 'error' }));
  }
  try {
    const last = JSON.parse(localStorage.getItem('lpq-last-share') || '{}');
    last.result = { title: data.title, artist: data.artist, releaseDate: data.releaseDate, partialLookup: !!data.partialLookup, notYetOut: !!data.notYetOut, lookup: verdict.status, spotifyUrl: data.spotifyUrl };
    localStorage.setItem('lpq-last-share', JSON.stringify(last));
  } catch {}

  const isPre = isPreReleaseResult(data);
  // Shelf-full only blocks shelf adds — pre-releases don't occupy shelf slots.
  if (!isPre) {
    const onShelf = albums.filter(a => !a.archived && !a.preRelease && !a.detached).length;
    if (onShelf >= settings.shelfSize) {
      switchView('shelf');
      showToast(settings.shelfSize < 20
        ? 'Shelf full — raise the limit in Settings or remove an album'
        : 'Shelf full — remove an album to make room');
      return;
    }
  }

  const releaseDate = data.releaseDate ?? null;
  const album = {
    id:          uid(),
    title:       data.title,
    artist:      data.artist || '',
    art:         data.art,
    spotifyUrl:  data.spotifyUrl,
    year:        data.year ?? (releaseDate ? releaseDate.slice(0, 4) : null),
    releaseDate: releaseDate,
    label:       data.label ?? null,
    addedAt:     Date.now(),
    vinyl:       false,
    detached:    false,
    archived:    false,
    preRelease:  isPre,
  };
  if (!isPre) album.shelfSince = album.addedAt;
  albums.unshift(album);
  save();
  render();
  switchView(isPre ? 'prerelease' : 'shelf');
  if (verdict.status === 'choose') {
    showToast(`Added ${data.title} — pick the right artist`);
    setTimeout(() => openEditDetails(album.id, verdict.choices), 400);
  } else if (verdict.status === 'error') {
    showToast(`Added ${data.title} — MusicBrainz is busy, trying again shortly`);
    retryDetailsLater(album.id);
  } else if (isPre && (!album.artist || !album.releaseDate)) {
    showToast(`Added ${data.title} — long-press it to add the ${album.artist ? 'release date' : 'artist and date'}`);
  } else {
    showToast(isPre ? `Added ${data.title} to Pre-Releases` : `Added ${data.title} to your shelf`);
  }
}

// ─── Toast ────────────────────────────────────────────────────────────────────
let toastTimer = null;
function showToast(msg, undo) {
  let $t = document.getElementById('toast');
  if (!$t) {
    $t = document.createElement('div');
    $t.id = 'toast';
    $t.className = 'toast toast--hidden';
    document.body.appendChild($t);
  }
  $t.textContent = msg;
  $t.classList.toggle('toast--action', !!undo);
  if (undo) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'toast-undo';
    b.textContent = 'Undo';
    b.addEventListener('click', () => { $t.classList.add('toast--hidden'); undo(); }, { once: true });
    $t.appendChild(b);
  }
  clearTimeout(toastTimer);
  $t.classList.remove('toast--hidden');
  toastTimer = setTimeout(() => $t.classList.add('toast--hidden'), undo ? 6000 : 3000);
}

// ─── Storage ──────────────────────────────────────────────────────────────────
function save() {
  try { localStorage.setItem('lpq', JSON.stringify(albums)); }
  catch (e) {
    console.warn('Storage full:', e);
    alert('Storage is getting full. Try using image URLs instead of uploading files to save space.');
  }
}

// ─── Render ───────────────────────────────────────────────────────────────────
function render() {
  renderShelf();
  renderVinyl();
  renderArchive();
  renderPreRelease();
}

function renderShelf() {
  const active = albums.filter(a => !a.archived && !a.preRelease && !a.detached);
  $shelf.innerHTML = '';
  $empty.style.display = active.length ? 'none' : 'flex';

  for (const a of active) {
    const card = document.createElement('div');
    card.className = 'album-card';
    card.dataset.id = a.id;
    card.setAttribute('role', 'listitem');
    card.setAttribute('aria-label', `${a.title} by ${a.artist}${a.spotifyUrl ? ' — opens Spotify' : ''}`);

    if (a.art) {
      const img = document.createElement('img');
      img.className = 'album-art';
      img.src = a.art;
      img.alt = '';
      img.loading = 'lazy';
      img.width  = 640;   // explicit intrinsic size — image load can never reflow the grid
      img.height = 640;
      img.decoding = 'async';
      card.appendChild(img);
    } else {
      const noArt = document.createElement('div');
      noArt.className = 'album-no-art';
      noArt.textContent = '♪';
      card.appendChild(noArt);
    }

    $shelf.appendChild(card);
  }
}

// Functions rather than consts: the first render runs before this line is reached.
function vinylMetaHtml(a) {
  return `<div class="vinyl-title">${esc(a.title)}</div>` +
    `<div class="vinyl-artist">${esc(a.artist)}</div>` +
    (a.year ? `<div class="vinyl-year">${esc(a.year)}</div>` : '');
}

function archiveMetaHtml(a) {
  return `<div class="archive-row-title">${esc(a.title)}</div>` +
    `<div class="archive-row-artist">${esc(a.artist)}</div>`;
}

function gotMetaHtml(a) {
  return `<div class="got-title">${esc(a.title)}</div>` +
    `<div class="got-artist">${esc(a.artist)}</div>` +
    `<div class="got-when">${esc(gotText(a))}</div>`;
}

// The record peeking out of its sleeve: black for vinyl, silver for a CD.
function discSvg(format) {
  const inner = format === 'CD'
    ? '<circle cx="50" cy="50" r="50" fill="#c9ccd3"/><circle cx="50" cy="50" r="43" fill="none" stroke="#e9ebf0" stroke-width="5"/><circle cx="50" cy="50" r="18" fill="#a9adb6"/>'
    : '<circle cx="50" cy="50" r="50" fill="#1b1b1d"/>' + [48, 45, 42, 39, 36, 33].map(r => `<circle cx="50" cy="50" r="${r}" fill="none" stroke="#3a3a3e" stroke-width=".8"/>`).join('') + '<circle cx="50" cy="50" r="17" fill="#f2a93b"/>';
  return `<svg class="got-disc" viewBox="0 0 100 100" aria-hidden="true">${inner}</svg>`;
}

// ─── Photos of your own copies ────────────────────────────────────────────────
// Pictures are too big for localStorage, so they live in the browser's database and the
// album only holds the id. Nothing is uploaded; they leave the phone only in a backup.
const PHOTO_SIZE  = 1400;            // px, longer side: fills a phone screen sharply
const PHOTO_BYTES = 1.5 * 1024 * 1024; // a busier picture is squeezed harder, so a backup can always hold it

function openPhotoDb() {
  photoDb ||= new Promise((resolve, reject) => {
    const r = indexedDB.open('lpq-photos', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id' });
    r.onsuccess = () => { r.result.onclose = () => { photoDb = null; }; resolve(r.result); };
    r.onerror = () => reject(r.error);
  }).catch(err => { photoDb = null; throw err; });
  return photoDb;
}

async function withPhotos(mode, work) {
  const db = await openPhotoDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('photos', mode);
    const req = work(tx.objectStore('photos'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('Photo storage failed'));
  });
}

// `records`: [{ id, blob, at }]. All are kept or none are.
async function savePhotos(records) {
  await withPhotos('readwrite', store => { for (const r of records) store.put(r); });
  for (const r of records) if (!photoUrls.has(r.id)) photoUrls.set(r.id, URL.createObjectURL(r.blob));
}

async function loadPhotos() {
  try {
    const records = await withPhotos('readonly', store => store.getAll());
    if (!records.length) return;
    let before = null;
    try { before = JSON.parse(localStorage.getItem('lpq-before-import') || 'null')?.albums; } catch {}
    const stale = stalePhotoIds(records, albums, Array.isArray(before) ? before : []);
    for (const r of records) if (!stale.includes(r.id)) photoUrls.set(r.id, URL.createObjectURL(r.blob));
    renderVinyl();
    if (stale.length) await withPhotos('readwrite', store => { for (const id of stale) store.delete(id); });
  } catch (err) { console.warn('[LPQ] Photos unavailable', err); } // normal covers show instead
}

// The whole picture, shrunk. Redrawing it also drops hidden details such as where it was taken.
async function shrinkPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const { w, h } = fitWithin(img.naturalWidth, img.naturalHeight, PHOTO_SIZE);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, w, h);
    let blob;
    for (const quality of [0.82, 0.6, 0.4]) {
      blob = await new Promise(done => canvas.toBlob(done, 'image/jpeg', quality));
      if (!blob) throw new Error('Could not shrink the photo');
      if (blob.size <= PHOTO_BYTES) break;
    }
    return blob;
  } finally { URL.revokeObjectURL(url); }
}

async function usePhoto(id, file) {
  if (!id || !file) return;
  let blob;
  try { blob = await shrinkPhoto(file); }
  catch { showToast('Couldn\'t read that photo — try another'); return; }
  const photo = 'ph-' + uid();
  try { await savePhotos([{ id: photo, blob, at: Date.now() }]); }
  catch { showToast('Couldn\'t save the photo — is your phone full?'); return; }
  if (!albums.find(a => a.id === id)?.got) return; // left Got in the meantime
  changePhysical(id, a => { a.photo = photo; }, 'Photo added — tap the cover to see it');
}

// The photo on its own, whole. A <dialog> so Android's back button and Escape close it.
function openPhoto(a) {
  $photoImg.src = photoUrls.get(a.photo);
  $photoImg.alt = `Your copy of ${a.title} by ${a.artist}`;
  document.getElementById('photoCaption').innerHTML = gotMetaHtml(a);
  $photoView.showModal();
  $photoView.focus(); // not the X, which would get an outline
}

function blobToText(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function textToBlob(text) {
  const bytes = atob(text.slice(PHOTO_PREFIX.length));
  return new Blob([Uint8Array.from(bytes, c => c.charCodeAt(0))], { type: 'image/jpeg' });
}

// { id: picture as text } for every photo in use.
async function photosForBackup() {
  const used = usedPhotoIds(albums);
  const out = {};
  if (!used.size) return out;
  for (const r of await withPhotos('readonly', store => store.getAll())) {
    if (used.has(r.id)) out[r.id] = await blobToText(r.blob);
  }
  return out;
}

async function restorePhotos(photos) {
  const used = usedPhotoIds(albums);
  const records = Object.entries(photos).filter(([id]) => used.has(id)).map(([id, text]) => ({ id, blob: textToBlob(text), at: Date.now() }));
  if (!records.length) return;
  await savePhotos(records);
  renderVinyl();
}

// The Got side, and which side is showing.
function renderGot(getCount) {
  const got = gotAlbums(albums);
  const showGot = physicalSide === 'got';
  $sideGet.setAttribute('aria-pressed', String(!showGot));
  $sideGot.setAttribute('aria-pressed', String(showGot));
  $sideGet.querySelector('.side-count').textContent = getCount || '';
  $sideGot.querySelector('.side-count').textContent = got.length || '';
  document.getElementById('getSide').hidden = showGot;
  document.getElementById('gotSide').hidden = !showGot;
  $gotEmpty.style.display = got.length ? 'none' : 'flex';
  $gotHint.hidden = !got.length; // the empty message says the same thing

  $gotGrid.replaceChildren();
  for (const a of got) {
    const card = document.createElement('div');
    card.className = 'got-card';
    card.dataset.id = a.id;
    card.setAttribute('role', 'listitem');
    card.setAttribute('aria-label', `${a.title} by ${a.artist}, ${gotText(a)}`);
    const sleeve = document.createElement('div');
    sleeve.className = 'got-sleeve';
    sleeve.innerHTML = discSvg(a.gotFormat);
    if (a.art) {
      const img = document.createElement('img');
      img.className = 'got-cover';
      img.src = a.art;
      img.alt = '';
      img.loading = 'lazy';
      img.width  = 640;
      img.height = 640;
      img.decoding = 'async';
      sleeve.prepend(img);
    } else {
      const noArt = document.createElement('div');
      noArt.className = 'got-cover got-cover--empty';
      noArt.textContent = '♪';
      sleeve.prepend(noArt);
    }
    if (photoUrls.has(a.photo)) {
      card.classList.add('got-card--photo');
      card.setAttribute('aria-label', card.getAttribute('aria-label') + ', tap to see your photo');
      sleeve.insertAdjacentHTML('beforeend', '<span class="got-camera"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg></span>');
    }
    const meta = document.createElement('div');
    meta.className = 'got-meta';
    meta.innerHTML = gotMetaHtml(a);
    card.append(sleeve, meta);
    $gotGrid.appendChild(card);
  }
}

const sideScroll = { get: 0, got: 0 }; // each side keeps its place
function setPhysicalSide(side) {
  if (side === physicalSide) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  sideScroll[physicalSide] = window.scrollY;
  physicalSide = side;
  sessionStorage.setItem('lpq-physical', side);
  renderVinyl();
  window.scrollTo(0, sideScroll[side]);
}

function renderVinyl() {
  const vinyl = albums.filter(a => a.vinyl);
  $vinylList.innerHTML = '';
  $vinylEmpty.style.display = vinyl.length ? 'none' : 'flex';
  renderGot(vinyl.length);

  for (const a of vinyl) {
    const row = document.createElement('div');
    row.className = 'vinyl-row';
    row.dataset.id = a.id;
    row.setAttribute('role', 'listitem');
    row.setAttribute('aria-label', `${a.title} by ${a.artist}`);

    const art = document.createElement('div');
    art.className = 'vinyl-art';
    if (a.art) {
      const img = document.createElement('img');
      img.src = a.art;
      img.alt = '';
      img.loading = 'lazy';
      img.width  = 640;   // explicit intrinsic size — image load can never reflow the grid
      img.height = 640;
      img.decoding = 'async';
      art.appendChild(img);
    } else {
      art.classList.add('vinyl-art--empty');
      art.textContent = '♪';
    }

    const meta = document.createElement('div');
    meta.className = 'vinyl-meta';
    meta.innerHTML = vinylMetaHtml(a);

    row.append(art, meta);
    $vinylList.appendChild(row);
  }
}

// Mosaic: dense crate-digging grid, artwork only, desaturated via CSS.
// List: compact rows with artist/title visible, same desaturation treatment.
// Both share the same long-press menu (Restore to Shelf / Buy on Vinyl / Delete)
// — see openContextMenu(), which is view-driven rather than DOM-structure-driven.
function renderArchive() {
  const archived = albums.filter(a => a.archived);
  const isList = settings.archiveView === 'list';
  $archiveGrid.className = isList ? 'archive-list' : 'archive-grid';
  $archiveGrid.innerHTML = '';
  $archiveEmpty.style.display = archived.length ? 'none' : 'flex';

  for (const a of archived) {
    const item = document.createElement('div');
    item.className = isList ? 'archive-row' : 'archive-cell';
    item.dataset.id = a.id;
    item.setAttribute('role', 'listitem');
    item.setAttribute('aria-label', `${a.title} by ${a.artist}, archived`);

    const artWrap = isList ? document.createElement('div') : item;
    if (isList) {
      artWrap.className = 'archive-row-thumb';
      item.appendChild(artWrap);
    }

    if (a.art) {
      const img = document.createElement('img');
      img.className = 'album-art';
      img.src = a.art;
      img.alt = '';
      img.loading = 'lazy';
      img.width  = 640;   // explicit intrinsic size — image load can never reflow the grid
      img.height = 640;
      img.decoding = 'async';
      artWrap.appendChild(img);
    } else {
      const noArt = document.createElement('div');
      noArt.className = 'album-no-art';
      noArt.textContent = '♪';
      artWrap.appendChild(noArt);
    }

    if (isList) {
      const meta = document.createElement('div');
      meta.className = 'archive-row-meta';
      meta.innerHTML = archiveMetaHtml(a);
      item.appendChild(meta);
    }

    $archiveGrid.appendChild(item);
  }
}

function renderPreRelease() {
  const upcoming = albums.filter(a => a.preRelease && !a.archived);
  // Nearest release date first. Albums already released and waiting on shelf
  // room sort naturally to the top too — their date is in the past, i.e. the
  // "nearest" of all. Unknown dates ("Coming soon") sort to the very end,
  // since there's no proximity to rank them by.
  upcoming.sort((a, b) => {
    if (!a.releaseDate && !b.releaseDate) return 0;
    if (!a.releaseDate) return 1;
    if (!b.releaseDate) return -1;
    return a.releaseDate < b.releaseDate ? -1 : a.releaseDate > b.releaseDate ? 1 : 0;
  });
  $preReleaseGrid.innerHTML = '';
  $preReleaseEmpty.style.display = upcoming.length ? 'none' : 'flex';

  for (const a of upcoming) {
    const shelfFull = !!a.shelfFullSince;
    const card = document.createElement('div');
    card.className = 'album-card';
    card.dataset.id = a.id;
    card.setAttribute('role', 'listitem');
    card.setAttribute('aria-label', shelfFull
      ? `${a.title} by ${a.artist} — released, waiting for shelf space`
      : `${a.title} by ${a.artist}, releasing ${a.releaseDate ?? 'soon'}`);

    if (a.art) {
      const img = document.createElement('img');
      img.className = 'album-art';
      img.src = a.art;
      img.alt = '';
      img.loading = 'lazy';
      img.width  = 640;   // explicit intrinsic size — image load can never reflow the grid
      img.height = 640;
      img.decoding = 'async';
      card.appendChild(img);
    } else {
      const noArt = document.createElement('div');
      noArt.className = 'album-no-art';
      noArt.textContent = '♪';
      card.appendChild(noArt);
    }

    const badge = document.createElement('div');
    badge.className = 'album-card__date';
    badge.textContent = shelfFull ? 'Shelf Full' : (a.releaseDate ? formatReleaseDate(a.releaseDate) : 'Coming soon');
    card.appendChild(badge);

    $preReleaseGrid.appendChild(card);
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

// ─── Mutations ────────────────────────────────────────────────────────────────
function toggleVinyl(id) {
  const a = albums.find(a => a.id === id);
  if (!a) return;
  a.vinyl = !a.vinyl;
  // Detached albums exist only for the vinyl list — clean them up when removed
  if (!a.vinyl && a.detached) albums = albums.filter(x => x.id !== id);
  save();
}

function archiveAlbum(id) {
  const a = albums.find(a => a.id === id);
  if (!a) return;
  a.archived = true;
  save();
  checkPreReleases(); // shelf slot just freed up — promote a waiting release, if any
  render();
}

function restoreAlbum(id) {
  const active = albums.filter(a => !a.archived && !a.preRelease && !a.detached);
  if (active.length >= settings.shelfSize) {
    showToast('Your shelf is full — remove an album to make room.');
    return;
  }
  const a = albums.find(a => a.id === id);
  if (!a) return;
  a.archived = false;
  a.shelfSince = Date.now();
  delete a.ghostUntil; // it's a real shelf card now — no placeholder needed
  save();
  render();
}

function deleteAlbum(id) {
  const a = albums.find(a => a.id === id);
  if (a?.got) detachAlbum(a); // you still own the record, so it stays in Got
  else albums = albums.filter(a => a.id !== id);
  save();
  checkPreReleases(); // shelf slot just freed up — promote a waiting release, if any
  render();
}

// Delete from archive — if the album is in Get or Got, keep it there
// as a detached entry rather than removing it entirely.
function deleteFromArchive(id) {
  const a = albums.find(a => a.id === id);
  if (!a) return;
  if (a.vinyl || a.got) {
    detachAlbum(a);
  } else {
    albums = albums.filter(x => x.id !== id);
  }
  save();
  render();
}

// Put an album back exactly as it was before a Get/Got change (it may have been deleted).
function undoTo(before, index) {
  const now = albums.findIndex(x => x.id === before.id);
  if (now >= 0) {
    clearGot(albums[now]);
    const { vinyl, got, gotFormat, gotAt, photo } = before;
    Object.assign(albums[now], got ? { vinyl, got, gotFormat, gotAt } : { vinyl }, photo ? { photo } : {});
  } else {
    albums.splice(Math.min(index, albums.length), 0, before);
  }
  save();
  renderVinyl();
}

// Change an album's place in Get/Got and offer to undo it.
function changePhysical(id, change, message) {
  const index = albums.findIndex(x => x.id === id);
  if (index < 0) return;
  const a = albums[index], before = { ...a };
  change(a);
  if (!a.vinyl && !a.got && a.detached) albums.splice(index, 1); // it was only here
  save();
  renderVinyl();
  showToast(message, () => undoTo(before, index));
}

// ─── View switching ───────────────────────────────────────────────────────────
function switchView(view) {
  currentView = view;
  sessionStorage.setItem('lpq-view', view);
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  document.querySelectorAll('.view').forEach(el => {
    el.classList.toggle('view--hidden', el.id !== `view${cap(view)}`);
  });
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('tab-btn--active', btn.dataset.view === view);
  });
  $addBtn.style.display = (view === 'shelf' || view === 'prerelease' || view === 'vinyl') ? '' : 'none';
}

// ─── Context menu ─────────────────────────────────────────────────────────────

// Build the artist · year · label subtitle string
function buildCtxSub(a) {
  let s = a.artist || '';
  if (a.preRelease && a.releaseDate) {
    s += (s ? ' · ' : '') + `Out ${formatReleaseDate(a.releaseDate)}`;
  } else if (a.year) {
    s += (s ? ' · ' : '') + a.year;
  }
  if (a.label) s += (s ? ' · ' : '') + a.label;
  return s;
}

// Rate-limit guard — persisted in localStorage so page refreshes respect it too.
function getRateLimit()       { return parseInt(localStorage.getItem('lpq-rl') || '0', 10); }
function setRateLimit(until)  { localStorage.setItem('lpq-rl', String(until)); }
function isRateLimited() {
  const until = getRateLimit();
  const limited = Date.now() < until;
  if (limited) console.warn('[LPQ] Spotify rate-limited for another', Math.ceil((until - Date.now()) / 1000), 'seconds — year/date fetches are paused.');
  return limited;
}

// Fetch and cache the label for an album that's missing it, then update
// the context menu subtitle live if it's still open for the same album.
// Source: MusicBrainz, not Spotify — Spotify's catalog API returns label:null
// for every album regardless of how well-documented it is.
// null = not yet fetched;  '' = fetched, no MusicBrainz match found.
async function fetchLabelForAlbum(a) {
  const showStatus = (msg) => {
    if (pendingContextId === a.id) $ctxArtist.textContent = buildCtxSub(a) + (buildCtxSub(a) ? ' · ' : '') + msg;
  };
  showStatus('fetching label…');
  a.label = await fetchLabelFromMusicBrainz(a.artist, a.title);
  save();
  if (pendingContextId === a.id) $ctxArtist.textContent = buildCtxSub(a);
}

function openContextMenu(id) {
  const a = albums.find(a => a.id === id);
  if (!a) return;
  pendingContextId = id;

  if (a.art) {
    $ctxArtImg.src    = a.art;
    $ctxArtImg.hidden = false;
    $ctxNoArt.hidden  = true;
  } else {
    $ctxArtImg.hidden = true;
    $ctxNoArt.hidden  = false;
  }
  $ctxTitle.textContent = a.title;
  $ctxArtist.textContent = buildCtxSub(a);
  const age = currentView === 'shelf' ? shelfAgeText(a) : onGotSide() ? gotText(a) : '';
  $ctxShelfAge.textContent = age;
  $ctxShelfAge.hidden = !age;
  // "Remove from..." names the Get Physical section/wishlist. "Buy on..."
  // names the format itself, so it tracks the Preferred Format setting —
  // "Buy on Vinyl" or "Buy on CD" — rather than being hardcoded to Vinyl.
  const preferredFormat = settings.preferredFormat || SETTINGS_DEFAULTS.preferredFormat;
  $ctxVinylLbl.textContent = a.vinyl ? 'Remove from Get Physical' : `Buy on ${preferredFormat}`;
  $ctxVinyl.classList.toggle('context-btn--active', !!a.vinyl && currentView !== 'vinyl'); // on Get itself, "Got it" is the highlighted row
  $ctxMoveToShelf.classList.toggle('visible', currentView === 'prerelease');
  $ctxRemoveLbl.textContent = a.preRelease ? 'Remove' : 'Remove from Shelf';

  // Each view exposes its own set of actions in the long-press menu.
  const inArchive = currentView === 'archive';
  const inVinyl   = currentView === 'vinyl';
  const inGot     = onGotSide();
  const inGet     = inVinyl && !inGot;
  $ctxGot.classList.toggle('context-btn--hidden', !inGet);
  $ctxGotFormat.classList.toggle('context-btn--hidden', !inGot);
  $ctxGotFormatLbl.textContent = a.gotFormat === 'CD' ? 'Change to vinyl' : 'Change to CD';
  $ctxPhotoTake.classList.toggle('context-btn--hidden', !inGot);
  $ctxPhotoPick.classList.toggle('context-btn--hidden', !inGot);
  $ctxPhotoClear.classList.toggle('context-btn--hidden', !inGot || !photoUrls.has(a.photo));
  $ctxGotBack.classList.toggle('context-btn--hidden', !inGot);
  $ctxGotRemove.classList.toggle('context-btn--hidden', !inGot);
  $ctxSpotify.classList.toggle('context-btn--hidden', !a.spotifyUrl || inArchive || inVinyl); // Play on Spotify: Shelf and Pre-Releases only (Archive and Get Physical carry no listening links, by design)
  $ctxEdit.classList.toggle('context-btn--hidden', currentView !== 'prerelease'); // Edit details: Pre-Releases only
  $ctxBuy.classList.toggle('context-btn--hidden', !inGet);                  // Buy and Vinted: Get only
  $ctxVinted.classList.toggle('context-btn--hidden', !inGet);
  $ctxVinyl.classList.toggle('context-btn--hidden', !!a.got);              // everywhere, incl. Archive, unless you already have it
  $ctxArchive.classList.toggle('context-btn--hidden', inArchive || inVinyl);
  $ctxRemove.classList.toggle('context-btn--hidden', inArchive || inVinyl);
  // Restore to Shelf: Archive always; Get Physical only for an archived album that still has a Spotify link
  // (that is the only way to listen to it, so the row says so and carries the Spotify logo).
  const restoreFromVinyl = inGet && a.archived && !!a.spotifyUrl;
  $ctxRestore.classList.toggle('context-btn--hidden', !(inArchive || restoreFromVinyl));
  const restoreSpotify = !!a.spotifyUrl && (inArchive || restoreFromVinyl);
  $ctxRestoreLbl.textContent = restoreSpotify ? 'Restore to Shelf to listen on' : 'Restore to Shelf'  // the Spotify logo that follows reads as the last word;
  $ctxRestoreLogo.hidden = !restoreSpotify;
  $ctxDelete.classList.toggle('context-btn--hidden', !inArchive);

  // .context-actions is a flex column; visual stacking order is controlled
  // here per-view (via style.order) rather than by moving shared DOM nodes
  // around, since $ctxVinyl/$ctxWiki etc. are reused across every view.
  const ORDER_BY_VIEW = {
    shelf:      { wiki: 0, vinyl: 1, archive: 2, remove: 3 },
    vinyl:      { got: 0, wiki: 1, buy: 2, vinted: 3, restore: 4, vinyl: 5, photoTake: 2, photoPick: 3, photoClear: 4, gotFormat: 5, gotBack: 6, gotRemove: 7 },
    prerelease: { wiki: 0, edit: 1, vinyl: 2, moveToShelf: 3, archive: 4, remove: 5 },
    archive:    { wiki: 0, restore: 1, vinyl: 2, delete: 3 }, // Restore to Shelf, Buy on Vinyl, Delete
  };
  const ord = ORDER_BY_VIEW[currentView] || ORDER_BY_VIEW.shelf;
  $ctxGot.style.order         = ord.got         ?? 0;
  $ctxGotFormat.style.order   = ord.gotFormat   ?? 0;
  $ctxPhotoTake.style.order   = ord.photoTake   ?? 0;
  $ctxPhotoPick.style.order   = ord.photoPick   ?? 0;
  $ctxPhotoClear.style.order  = ord.photoClear  ?? 0;
  $ctxGotBack.style.order     = ord.gotBack     ?? 0;
  $ctxGotRemove.style.order   = ord.gotRemove   ?? 0;
  $ctxWiki.style.order        = ord.wiki        ?? 0;
  $ctxSpotify.style.order     = ord.wiki        ?? 0; // sits straight after Wikipedia (later in the markup)
  $ctxEdit.style.order        = ord.edit        ?? 0;
  $ctxBuy.style.order         = ord.buy         ?? 0;
  $ctxVinted.style.order      = ord.vinted      ?? 0;
  $ctxVinyl.style.order       = ord.vinyl       ?? 0;
  $ctxMoveToShelf.style.order = ord.moveToShelf ?? 0;
  $ctxArchive.style.order     = ord.archive     ?? 0;
  $ctxRemove.style.order      = ord.remove      ?? 0;
  $ctxRestore.style.order     = ord.restore     ?? 0;
  $ctxDelete.style.order      = ord.delete      ?? 0;

  // Fetch label on-demand if not yet confirmed (null = untried; '' = no MusicBrainz match)
  if (a.label == null && a.artist && a.title) {
    fetchLabelForAlbum(a);
  }

  $contextMenu.hidden = false;
  $overlay.classList.add('visible');
  requestAnimationFrame(() => requestAnimationFrame(() => $contextMenu.classList.add('open')));
}

function closeContextMenu() {
  pendingContextId = null;
  $contextMenu.classList.remove('open');
  $overlay.classList.remove('visible');
  setTimeout(() => { $contextMenu.hidden = true; }, 300);
}

// ─── Long press ───────────────────────────────────────────────────────────────
let lpTimer      = null;
let lpPressTimer = null;
let lpFired      = false;
let lpStart      = null;
let lpCard       = null;

function cancelLp() {
  clearTimeout(lpTimer);
  clearTimeout(lpPressTimer);
  lpCard?.classList.remove('album-card--pressing');
  lpStart = null;
  lpCard  = null;
}

// Shared long-press starter for every album surface. The press-scale visual is
// DELAYED 120ms so a touch that immediately becomes a scroll never scales the
// card — cards must stay perfectly still while the user scrolls the grid.
function startLongPress(el, e) {
  lpFired = false;
  lpCard  = el;
  lpStart = { x: e.clientX, y: e.clientY };
  lpPressTimer = setTimeout(() => el.classList.add('album-card--pressing'), 120);
  lpTimer = setTimeout(() => {
    lpFired = true;
    el.classList.remove('album-card--pressing');
    navigator.vibrate?.(12);
    openContextMenu(el.dataset.id);
  }, 450);
}

// Attach the pointer lifecycle (down/move/up/cancel + suppressed contextmenu)
// to a grid container. `cardSelector` picks the pressable element; `skip`
// optionally marks cards that should stay inert.
function bindLongPress(container, cardSelector, skip) {
  container.addEventListener('pointerdown', e => {
    const el = e.target.closest(cardSelector);
    if (!el || (skip && skip(el))) return;
    startLongPress(el, e);
  });
  container.addEventListener('pointermove', e => {
    if (!lpStart) return;
    if (Math.abs(e.clientX - lpStart.x) > 8 || Math.abs(e.clientY - lpStart.y) > 8) cancelLp();
  });
  container.addEventListener('pointerup',     cancelLp);
  container.addEventListener('pointercancel', cancelLp);
  container.addEventListener('contextmenu',   e => e.preventDefault());
}

// ─── Backup: export / import ──────────────────────────────────────────────────
// Everything LPQ knows lives in this browser's storage, so Settings can save it
// to a file (kept in Drive, email, ...) and restore it from one.
// Albums saved while the page reader kept Spotify's "| Spotify" title suffix on the artist.
function cleanSpotifyArtistSuffix() {
  let changed = false;
  for (const a of albums) {
    if (typeof a.artist === 'string' && /\s*\|\s*Spotify\s*$/i.test(a.artist)) {
      a.artist = a.artist.replace(/\s*\|\s*Spotify\s*$/i, '').trim();
      a.label = null; // any label looked up for the wrong artist name is worth retrying
      changed = true;
    }
  }
  if (changed) save();
}

function lsNum(k) { const n = Number(localStorage.getItem(k)); return Number.isFinite(n) && n > 0 ? n : 0; }

function buildBackup() {
  return {
    app: 'LPQ',
    backupVersion: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    settings: { ...settings },
    albums,
  };
}

// Save the file by downloading it (works wherever the share sheet doesn't).
function downloadBackupFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function exportBackup() {
  const recordFailure = err => {
    const reason = `${err?.name || 'Error'}: ${err?.message || err}`;
    try { localStorage.setItem('lpq-last-export-error', `${new Date().toISOString()} ${reason}`); } catch {}
    return reason;
  };
  let file, photos = {}, photosMissed = false;
  try { photos = await photosForBackup(); }
  catch (err) { recordFailure(err); photosMissed = true; } // still back up the albums
  try {
    const name = `lpq-backup-${localISODate()}.json`;
    file = new File([JSON.stringify({ ...buildBackup(), photos }, null, 1)], name, { type: 'application/json' });
  } catch (err) {
    showToast('Couldn\'t create the backup: ' + recordFailure(err));
    return;
  }

  let note = 'Backup ready';
  let shared = false;
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'LPQ backup' }); // share sheet: Drive, email, ...
      shared = true;
    } catch (err) {
      if (err?.name === 'AbortError') return; // closed the share sheet — nothing was saved
      recordFailure(err);                      // share sheet refused — fall back to a download below
      note = 'Share sheet unavailable — backup saved to Downloads';
    }
  }
  if (!shared) {
    try { downloadBackupFile(file); }
    catch (err) { showToast('Couldn\'t create the backup: ' + recordFailure(err)); return; }
  }
  localStorage.setItem('lpq-last-backup', String(Date.now()));
  renderBackupStatus();
  showToast(photosMissed ? 'Backed up, but your photos couldn\'t be included' : note);
}

function hideImportPanel() {
  pendingImport = null;
  document.getElementById('importPanel').hidden = true;
}

async function chooseBackupFile(file) {
  if (!file) return;
  hideImportPanel();
  try {
    if (file.size > BACKUP_MAX_BYTES) throw new Error('That file is too large to be an LPQ backup.');
    pendingImport = parseBackup(await file.text());
  } catch (err) {
    showToast(err.message || 'Couldn\'t read that file');
    return;
  }
  document.getElementById('importSummary').textContent = describeBackup(pendingImport);
  const panel = document.getElementById('importPanel');
  panel.hidden = false;
  panel.focus();
}

function snapshotBeforeImport() {
  try {
    localStorage.setItem('lpq-before-import', JSON.stringify({ at: Date.now(), albums, settings }));
  } catch { /* storage too full for a safety copy — carry on, the import still works */ }
}

function applyImport(mode) {
  const b = pendingImport;
  if (!b) return;
  snapshotBeforeImport();
  let message;
  if (mode === 'replace') {
    albums = b.albums;
    settings = b.settings;
    saveSettings();
    message = `Restored ${b.albums.length} album${b.albums.length === 1 ? '' : 's'} and your settings`;
  } else {
    const { added, dupes, toArchive } = mergeAlbums(albums, b.albums, settings.shelfSize);
    message = `Added ${added} album${added === 1 ? '' : 's'}` + (dupes ? `, skipped ${dupes} you already have` : '') + (toArchive ? `, ${toArchive} went to Archive (shelf full)` : '');
  }
  save();
  checkPreReleases();
  render();
  applySettingsUI();
  hideImportPanel();
  renderUndoRow();
  showToast(message);
  restorePhotos(b.photos).catch(() => showToast('Albums restored, but your photos couldn\'t be saved'));
}

function undoImport() {
  let snap = null;
  try { snap = JSON.parse(localStorage.getItem('lpq-before-import') || 'null'); } catch {}
  if (!snap || !Array.isArray(snap.albums)) return;
  albums = snap.albums;
  settings = { ...SETTINGS_DEFAULTS, ...(snap.settings || {}) };
  saveSettings();
  save();
  render();
  applySettingsUI();
  localStorage.removeItem('lpq-before-import');
  renderUndoRow();
  showToast('Import undone');
}

function renderUndoRow() {
  const row = document.getElementById('undoRow');
  let snap = null;
  try { snap = JSON.parse(localStorage.getItem('lpq-before-import') || 'null'); } catch {}
  if (snap && Date.now() - snap.at > 7 * DAY_MS) { localStorage.removeItem('lpq-before-import'); snap = null; }
  row.hidden = !snap;
  if (snap) {
    const mins = Math.max(0, Math.round((Date.now() - snap.at) / 60000));
    document.getElementById('undoText').textContent = `Your albums and settings from before the last import are saved (${mins < 1 ? 'just now' : mins < 60 ? mins + ' min ago' : mins < 1440 ? Math.round(mins / 60) + ' h ago' : Math.round(mins / 1440) + ' d ago'}).`;
  }
}

function backupIsDue(now = Date.now()) {
  if (!albums.length) return false;
  const last = lsNum('lpq-last-backup');
  const since = last || lsNum('lpq-first-seen') || now;
  return now - since >= (last ? BACKUP_NUDGE_MS : BACKUP_FIRST_NUDGE_MS);
}

function renderBackupStatus() {
  const el = document.getElementById('backupStatus');
  if (!el) return;
  const last = lsNum('lpq-last-backup');
  const days = Math.floor((Date.now() - last) / DAY_MS);
  const when = !last ? 'never' : days < 1 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
  const due = backupIsDue();
  el.textContent = `Last backup: ${when}` + (due ? ' — due for a backup' : '');
  el.classList.toggle('is-due', due);
}

// Once a month (sooner if you've never backed up), a one-line reminder on opening the app.
function maybeNudgeBackup(skip) {
  if (!localStorage.getItem('lpq-first-seen')) localStorage.setItem('lpq-first-seen', String(Date.now()));
  if (skip || !backupIsDue()) return;
  if (Date.now() - lsNum('lpq-nudged-at') < BACKUP_NUDGE_REPEAT_MS) return;
  localStorage.setItem('lpq-nudged-at', String(Date.now()));
  setTimeout(() => showToast('Time to back up your albums — Settings → Backup'), 2500);
}

function bindBackup() {
  const file = document.getElementById('backupFile');
  document.getElementById('backupExport').addEventListener('click', exportBackup);
  document.getElementById('backupImport').addEventListener('click', () => file.click());
  file.addEventListener('change', () => { const f = file.files[0]; file.value = ''; chooseBackupFile(f); });
  document.getElementById('importReplace').addEventListener('click', () => applyImport('replace'));
  document.getElementById('importMerge').addEventListener('click', () => applyImport('merge'));
  document.getElementById('importCancel').addEventListener('click', hideImportPanel);
  document.getElementById('importUndo').addEventListener('click', undoImport);
  renderUndoRow();
  renderBackupStatus();
}

// ─── Swipe between tabs ───────────────────────────────────────────────────────
// A quick sideways flick moves to the neighbouring tab in bottom-bar order (no
// wrap-around, no sliding animation — same instant switch as tapping a tab).
// It stays out of the way of: vertical scrolling (must be mostly horizontal),
// slow drags, form controls (the Shelf Size slider), an open sheet or menu, a
// long-press, multi-finger gestures, and the screen edges where Android's own
// back gesture lives.
const SWIPE_MIN_DX   = 60;   // px of horizontal travel
const SWIPE_MAX_MS   = 600;  // slower than this is a drag, not a flick
const SWIPE_RATIO    = 1.8;  // horizontal must beat vertical by this factor
const SWIPE_EDGE_PX  = 24;
let swipeStart = null;

function bindSwipeNav() {
  document.addEventListener('touchstart', e => {
    swipeStart = null;
    lpFired = false; // so touchend can tell a long-press in *this* touch from a stale one
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientX < SWIPE_EDGE_PX || t.clientX > window.innerWidth - SWIPE_EDGE_PX) return;
    if (e.target.closest('input, textarea, select, button, [contenteditable]')) return;
    if ($photoView.open || $overlay.classList.contains('visible') || !$modal.hidden || !$editSheet.hidden || !$contextMenu.hidden) return;
    swipeStart = { x: t.clientX, y: t.clientY, at: Date.now() };
  }, { passive: true });

  document.addEventListener('touchmove', e => {
    if (e.touches.length > 1) swipeStart = null;
  }, { passive: true });

  document.addEventListener('touchcancel', () => { swipeStart = null; }, { passive: true });

  document.addEventListener('touchend', e => {
    const start = swipeStart;
    swipeStart = null;
    if (!start || lpFired) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Date.now() - start.at > SWIPE_MAX_MS) return;
    if (Math.abs(dx) < SWIPE_MIN_DX || Math.abs(dx) < Math.abs(dy) * SWIPE_RATIO) return;
    const order = [...document.querySelectorAll('.tab-btn')].map(b => b.dataset.view);
    const next = order[order.indexOf(currentView) + (dx < 0 ? 1 : -1)];
    if (next) switchView(next);
  }, { passive: true });
}

// ─── Event wiring ─────────────────────────────────────────────────────────────
// Settings → Lookup Diagnostics: runs each stage of an album lookup on this
// device and prints the outcome, so a failure that only happens on one
// phone/network can be pinpointed without devtools.
async function runLookupDiagnostics(rawUrl) {
  const out = document.getElementById('diagOut');
  const lines = [];
  const log = s => { lines.push(s); out.textContent = lines.join('\n'); };
  const step = async (name, fn) => {
    const t0 = Date.now();
    try { log(`${name}: ${await fn()} (${Date.now() - t0}ms)`); }
    catch (e) { log(`${name}: FAILED ${e?.name || ''} ${e?.message || e} (${Date.now() - t0}ms)`); }
  };
  const id = extractAlbumId(rawUrl);
  log(`${APP_VERSION} | online=${navigator.onLine} | AbortSignal.timeout=${typeof AbortSignal?.timeout} | rateLimitedUntil=${getRateLimit() || 'none'}`);
  const exportErr = localStorage.getItem('lpq-last-export-error');
  log('Last backup error: ' + (exportErr || 'none'));
  if (!id) { log('No album id found in that link'); return; }
  const url = (rawUrl.match(SPOTIFY_LINK_RE)?.[0] || 'https://open.spotify.com/album/' + id).split('?')[0];
  const isPre = url.includes('/prerelease/');
  log(`link: ${url}`);
  await step('1 catalog (via proxy)', async () => {
    if (isPre) return 'skipped — pre-release links are not in the catalog';
    const r = await fetch(`${SPOTIFY_PROXY}/album/${id}`);
    if (!r.ok) return 'HTTP ' + r.status + ' retry-after=' + r.headers.get('retry-after');
    const d = await r.json();
    return `${d.name} | ${d.release_date} | restricted=${!!d.tracks?.items?.some(t => t.restrictions?.reason === 'market')}`;
  });
  let oembedTitle = '';
  await step('2 oembed', async () => {
    const r = await fetch('https://open.spotify.com/oembed?url=' + encodeURIComponent(url));
    if (!r.ok) return 'HTTP ' + r.status;
    oembedTitle = (await r.json()).title || '';
    return oembedTitle;
  });
  await step('3 musicbrainz (via proxy)', async () => {
    if (!oembedTitle) return 'skipped — no title from step 2';
    const r = await fetch(`${SPOTIFY_PROXY}/mb/albums?` + new URLSearchParams({ title: oembedTitle, limit: '5' }));
    if (!r.ok) return 'HTTP ' + r.status;
    const res = (await r.json()).results || [];
    return `${res.length} result(s)` + (res[0] ? ` | first: ${res[0].title} - ${res[0].artist} | ${res[0].date || 'no date'}` : '');
  });
  await step('4 full lookup', async () => {
    const r = await fetchSpotifyAlbum(id, url);
    const v = await resolveDetails(r).catch(() => ({ status: 'error' }));
    return `${r.title} | ${r.artist || '(no artist)'} | ${r.releaseDate || '(no date)'} | musicbrainz: ${v.status}`;
  });
  try {
    const last = localStorage.getItem('lpq-last-share');
    if (last) log('Last share received:\n' + JSON.stringify(JSON.parse(last), null, 1));
  } catch {}
}

function bindEvents() {
  bindSearchEvents();
  bindSwipeNav();
  bindBackup();
  bindCoverSwap();
  document.getElementById('diagRun').addEventListener('click', () => {
    const v = document.getElementById('diagUrl').value.trim();
    if (v) runLookupDiagnostics(v);
  });
  // ── Nav ───────────────────────────────────────────────────────────────────
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // ── Long press on shelf ───────────────────────────────────────────────────
  bindLongPress($shelf, '.album-card');

  $shelf.addEventListener('click', e => {
    if (lpFired) { lpFired = false; return; }
    const card = e.target.closest('.album-card');
    if (!card) return;
    const a = albums.find(a => a.id === card.dataset.id);
    if (a?.spotifyUrl) window.location.href = toSpotifyUri(a.spotifyUrl);
  });

  // ── Long press on pre-release grid (mirrors shelf) ───────────────────────
  bindLongPress($preReleaseGrid, '.album-card');

  $preReleaseGrid.addEventListener('click', e => {
    if (lpFired) { lpFired = false; return; }
    const card = e.target.closest('.album-card');
    if (!card) return;
    const a = albums.find(a => a.id === card.dataset.id);
    // Once released with nowhere on the shelf to go, the Spotify shortcut is
    // disabled (album's "current" release isn't really tracked as active
    // listening yet) — everything else (long-press menu) still works normally.
    if (a?.shelfFullSince) return;
    if (a?.spotifyUrl) window.location.href = toSpotifyUri(a.spotifyUrl);
  });

  // ── Long press on archive mosaic (no tap action — menu only) ─────────────
  bindLongPress($archiveGrid, '.archive-cell, .archive-row'); // both Mosaic and List views

  // ── Long press on vinyl rows (mirrors shelf) ─────────────────────────────
  bindLongPress($vinylList, '.vinyl-row');

  // Tapping a Get Physical album's artwork opens your shop's search for it in
  // your preferred format (same link as long-press > Buy). Not Spotify: this
  // list is a shopping list, not a streaming shortcut. Taps beside the artwork
  // do nothing, so scrolling by the text can't fling you into a shop.
  $vinylList.addEventListener('click', e => {
    if (lpFired) { lpFired = false; return; }
    const row = e.target.closest('.vinyl-row');
    if (!row) return;
    const art = row.querySelector('.vinyl-art')?.getBoundingClientRect();
    if (!art || e.clientX < art.left || e.clientX > art.right || e.clientY < art.top || e.clientY > art.bottom) return;
    const a = albums.find(a => a.id === row.dataset.id);
    if (!a) return;
    window.open(shopSearchUrl(a), '_blank');
  });

  // ── Get | Got ────────────────────────────────────────────────────────────
  $sideGet.addEventListener('click', () => setPhysicalSide('get'));
  $sideGot.addEventListener('click', () => setPhysicalSide('got'));
  bindLongPress($gotGrid, '.got-card');
  $gotGrid.addEventListener('click', e => { // a tap shows your photo, or the menu if there isn't one
    if (lpFired) { lpFired = false; return; }
    const a = albums.find(x => x.id === e.target.closest('.got-card')?.dataset.id);
    if (!a) return;
    if (photoUrls.has(a.photo)) openPhoto(a);
    else openContextMenu(a.id);
  });
  $photoView.addEventListener('click', () => $photoView.close());

  const gotAction = (btn, change, message) => btn.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    closeContextMenu();
    changePhysical(id, change, message);
  });
  gotAction($ctxGot, a => markGot(a, settings.preferredFormat, Date.now()), 'Moved to Got');
  gotAction($ctxGotBack, moveBackToGet, 'Moved back to Get');
  gotAction($ctxGotRemove, clearGot, 'Removed from Got');
  gotAction($ctxPhotoClear, a => { delete a.photo; }, 'Photo removed');
  for (const [btn, inputId] of [[$ctxPhotoTake, 'photoCamera'], [$ctxPhotoPick, 'photoGallery']]) {
    const input = document.getElementById(inputId);
    btn.addEventListener('click', () => {
      photoForId = pendingContextId;
      closeContextMenu();
      input.click();
    });
    input.addEventListener('change', () => { const f = input.files[0]; input.value = ''; usePhoto(photoForId, f); });
  }
  $ctxGotFormat.addEventListener('click', () => {
    const a = albums.find(x => x.id === pendingContextId);
    closeContextMenu();
    if (!a?.got) return;
    a.gotFormat = a.gotFormat === 'CD' ? 'Vinyl' : 'CD';
    save();
    renderVinyl();
  });

  // ── Context menu actions ──────────────────────────────────────────────────
  $ctxMoveToShelf.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    const a = albums.find(a => a.id === id);
    if (!a) return;
    // No shelf-size check — this reclassifies an existing album, not a new add
    a.preRelease = false;
    a.shelfSince = Date.now();
    delete a.shelfFullSince;
    moveAlbumToFront(id); // lands at the top of the Shelf feed
    save();
    render();
    showToast('Moved to shelf');
    closeContextMenu();
  });

  $ctxWiki.addEventListener('click', async () => {
    const id = pendingContextId;
    if (!id) return;
    const a = albums.find(a => a.id === id);
    if (!a) return;
    closeContextMenu();
    // Look up first, then open the resolved URL in one step — matches the
    // Buy button's proven-working pattern. The earlier version opened a
    // blank tab immediately and redirected it once the lookup resolved;
    // that two-step open-then-redirect is unreliable inside an installed
    // Android PWA (the redirect can silently fail), which is why taps
    // sometimes did nothing at all rather than erroring visibly.
    showToast('Looking up Wikipedia…');
    try {
      const url = await findWikipediaUrl(a);
      if (!url) { showToast('No Wikipedia article found'); return; }
      const win = window.open(url, '_blank');
      if (!win) window.location.href = url; // popup blocked — fall back to same tab
    } catch {
      showToast('Couldn\'t reach Wikipedia');
    }
  });

  $ctxBuy.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    const a = albums.find(a => a.id === id);
    if (!a) return;
    window.open(shopSearchUrl(a), '_blank');
    closeContextMenu();
  });

  $ctxSpotify.addEventListener('click', () => {
    const a = albums.find(x => x.id === pendingContextId);
    if (!a?.spotifyUrl) return;
    closeContextMenu();
    window.location.href = toSpotifyUri(a.spotifyUrl);
  });

  $ctxEdit.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    closeContextMenu();
    setTimeout(() => openEditDetails(id), 200);
  });
  $editClose.addEventListener('click', closeEditDetails);
  $editFind.addEventListener('click', findEditSuggestions);
  $editForm.addEventListener('submit', saveEditDetails);

  $ctxVinted.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    const a = albums.find(a => a.id === id);
    if (!a) return;
    const web = vintedSearchUrl(a);
    closeContextMenu();
    if (/android/i.test(navigator.userAgent)) window.location.href = vintedIntentUrl(web);
    else window.open(web, '_blank'); // elsewhere the link itself opens the app if the system allows
  });

  $ctxVinyl.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    toggleVinyl(id);
    const a = albums.find(a => a.id === id);
    showToast(a?.vinyl ? 'Added to Get Physical wishlist' : 'Removed from Get Physical wishlist');
    renderVinyl();
    closeContextMenu();
  });

  $ctxArchive.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    closeContextMenu();
    setTimeout(() => { archiveAlbum(id); showToast('Archived'); }, 180);
  });

  $ctxRemove.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    closeContextMenu();
    setTimeout(() => {
      if (settings.archiveOnRemove) {
        archiveAlbum(id);
        showToast('Moved to archive');
      } else {
        const owned = albums.find(a => a.id === id)?.got;
        deleteAlbum(id);
        showToast(owned ? 'Removed from shelf, still in Got' : 'Removed from shelf');
      }
    }, 180);
  });

  // Archive-view actions
  $ctxRestore.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    closeContextMenu();
    setTimeout(() => restoreAlbum(id), 180); // shows its own toast if the shelf is full
  });

  $ctxDelete.addEventListener('click', () => {
    const id = pendingContextId;
    if (!id) return;
    closeContextMenu();
    setTimeout(() => {
      const owned = albums.find(a => a.id === id)?.got;
      deleteFromArchive(id);
      showToast(owned ? 'Removed from Archive, still in Got' : 'Deleted');
    }, 180);
  });

  // ── Overlay closes whatever is open ──────────────────────────────────────
  $overlay.addEventListener('click', () => {
    if (!$editSheet.hidden)        closeEditDetails();
    else if (!$modal.hidden)       closeModal();
    else if (!$contextMenu.hidden) closeContextMenu();
  });

  // ── Modal open / close ────────────────────────────────────────────────────
  $addBtn.addEventListener('click', () => {
    // Vinyl and pre-release tabs don't occupy shelf slots — always allow.
    if (currentView === 'shelf') {
      if (albums.filter(a => !a.archived && !a.preRelease && !a.detached).length >= settings.shelfSize) {
        showToast(settings.shelfSize < 20
          ? 'Shelf full — raise the limit in Settings or remove an album'
          : 'Shelf full — remove an album to make room');
        return;
      }
    }
    openModal();
  });
  $closeBtn.addEventListener('click', closeModal);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (!$editSheet.hidden)        closeEditDetails();
    else if (!$modal.hidden)       closeModal();
    else if (!$contextMenu.hidden) closeContextMenu();
  });

  // ── Settings ──────────────────────────────────────────────────────────────
  $settingArchive.addEventListener('change', () => {
    settings.archiveOnRemove = $settingArchive.checked;
    saveSettings();
  });

  $settingShelfSize.addEventListener('input', () => {
    settings.shelfSize = parseInt($settingShelfSize.value, 10);
    $shelfSizeVal.textContent = settings.shelfSize;
    saveSettings();
    checkPreReleases(); // raising the limit may free room for a waiting release
    render();
  });

  let shopUrlTimer;
  $settingShopUrl.addEventListener('input', () => {
    clearTimeout(shopUrlTimer);
    shopUrlTimer = setTimeout(() => {
      settings.shopUrl = $settingShopUrl.value.trim() || SETTINGS_DEFAULTS.shopUrl;
      saveSettings();
    }, 600);
  });

  const setArchiveView = (view) => {
    settings.archiveView = view;
    saveSettings();
    applySettingsUI();
    renderArchive();
  };
  $settingArchiveViewMosaic.addEventListener('click', () => setArchiveView('mosaic'));
  $settingArchiveViewList.addEventListener('click', () => setArchiveView('list'));

  const setPreferredFormat = (format) => {
    settings.preferredFormat = format;
    saveSettings();
    applySettingsUI();
  };
  $settingFormatVinyl.addEventListener('click', () => setPreferredFormat('Vinyl'));
  $settingFormatCD.addEventListener('click', () => setPreferredFormat('CD'));

  // ── Form submit ───────────────────────────────────────────────────────────
  $form.addEventListener('submit', onSubmit);
}

// ─── Add flow: Spotify search ─────────────────────────────────────────────────

// Singles crowd out albums in some queries (Spotify returns 10 per request), so
// fetch one extra page when too few albums/EPs survive the filter.
async function spotifySearchAlbums(q, signal) {
  const kept = [];
  const seen = new Set();
  for (const offset of [0, SEARCH_PAGE_SIZE]) {
    const res = await fetch(`${SPOTIFY_PROXY}/search?` + new URLSearchParams({ q, limit: String(SEARCH_PAGE_SIZE), offset: String(offset) }), { signal });
    if (!res.ok) {
      const err = new Error('search ' + res.status);
      err.status = res.status;
      throw err;
    }
    const items = (await res.json()).albums?.items ?? [];
    for (const item of items) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      if (isAlbumOrEp(item)) kept.push(toSearchResult(item));
    }
    if (kept.length >= 6 || items.length < SEARCH_PAGE_SIZE) break;
  }
  return kept;
}

function setSearchStatus(text, { loading = false, error = false, retry = false } = {}) {
  $searchStatusText.textContent = text;
  $searchSpinner.hidden = !loading;
  $searchRetry.hidden   = !retry;
  $searchStatus.classList.toggle('is-error', error);
}

// On Pre-Releases, where search is weakest, keep a note pointing at the paste
// option in the same box. Hidden while a pasted link is being shown.
function updatePreNote(linkActive) {
  $searchPreNote.hidden = linkActive || currentView !== 'prerelease';
}

// The box holds a Spotify album/pre-release link rather than a search.
const SPOTIFY_LINK_RE = /https?:\/\/open\.spotify\.com\/(?:intl-[a-z]+\/)?(?:album|prerelease)\/[A-Za-z0-9]+[^\s]*/i;

// Wipe everything the pasted-link path shows or has fetched.
function clearLinkUI() {
  clearTimeout(linkTimer);
  lookupSeq++; // invalidates any lookup still in flight
  $albumPreview.hidden = true;
  $previewArt.removeAttribute('src'); // don't let the previous album's art flash
  $previewArt.hidden = true;
  $previewTitle.textContent = '';
  $previewArtist.textContent = '';
  $artistInput.value = '';            // …nor its artist/date linger in the manual fields
  $releaseDateInput.value = '';
  $artistField.classList.remove('visible');
  $releaseDateField.classList.remove('visible');
  $fetchError.classList.remove('fetch-error--info');
  $fetchError.hidden = true;
  $fetchLoading.hidden = true;
  $detailSuggestions.replaceChildren();
  $detailSuggestions.hidden = true;
}

// A pasted Spotify link: look it up and preview it in place of search results.
function startLinkLookup(rawUrl, delay = 400) {
  const albumId = extractAlbumId(rawUrl);
  const seq = lookupSeq;
  if (!albumId) return;
  // Pre-releases often come back without artist/date, so on that tab the manual fields appear straight away.
  const onPre = currentView === 'prerelease';
  $artistField.classList.toggle('visible', onPre);
  $releaseDateField.classList.toggle('visible', onPre);
  $fetchLoadingText.textContent = 'Looking up album…';
  $fetchLoading.hidden = false;
  linkTimer = setTimeout(async () => {
    try {
      const data = await fetchSpotifyAlbum(albumId, rawUrl);
      if (seq !== lookupSeq) return; // stale — user typed something else or closed the modal
      // No artist, or a pre-release with no date? Ask MusicBrainz.
      let verdict = { status: 'complete' };
      if (!data.artist || (isPreReleaseResult(data) && !data.releaseDate)) {
        $fetchLoadingText.textContent = 'Finding artist and date…';
        verdict = await resolveDetails(data).catch(() => ({ status: 'error' }));
        if (seq !== lookupSeq) return;
      }
      fetchedAlbum = {
        title:       data.title,
        artist:      data.artist,
        art:         data.art,
        spotifyUrl:  data.spotifyUrl,
        year:        data.year,
        releaseDate: data.releaseDate ?? null,
        label:       data.label ?? null,
        notYetOut:   !!data.notYetOut,
      };
      if (fetchedAlbum.art) $previewArt.src = fetchedAlbum.art;
      else $previewArt.removeAttribute('src');
      $previewArt.hidden = !fetchedAlbum.art;
      $previewTitle.textContent = fetchedAlbum.title;
      const isVinyl = currentView === 'vinyl';
      // If opened from the Pre-Releases tab, always treat as pre-release —
      // oEmbed albums without a /prerelease/ URL or release date won't auto-detect.
      const isPre = !isVinyl && (isPreReleaseResult(fetchedAlbum) || currentView === 'prerelease');
      const hasMeta = isPre && fetchedAlbum.releaseDate;
      $previewArtist.textContent = (fetchedAlbum.artist || '') +
        (hasMeta ? `${fetchedAlbum.artist ? ' · ' : ''}Out ${formatReleaseDate(fetchedAlbum.releaseDate)}`
                 : (fetchedAlbum.year ? `${fetchedAlbum.artist ? ' · ' : ''}${fetchedAlbum.year}` : ''));
      // Show the artist/date boxes whenever something is still missing, on any tab.
      const missing = !fetchedAlbum.artist || (isPre && !fetchedAlbum.releaseDate);
      const showFields = onPre || missing;
      $artistField.classList.toggle('visible', showFields);
      $releaseDateField.classList.toggle('visible', showFields);
      if (showFields) {
        $artistInput.value      = fetchedAlbum.artist || '';
        $releaseDateInput.value = fetchedAlbum.releaseDate || '';
      }
      if (verdict.status === 'choose') {
        renderSuggestionButtons($detailSuggestions, verdict.choices, c => {
          $artistInput.value = c.artist;
          const d = usableReleaseDate(c.date);
          $releaseDateInput.value = d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '';
        });
      }
      // Say what's still needed, so the person knows what to do.
      if (verdict.status === 'choose') {
        $fetchError.textContent = 'Several albums match — pick one below, or type the artist and date.';
      } else if (missing) {
        $fetchError.textContent = 'Couldn\'t find the artist' + (isPre ? ' and date' : '') + ' automatically — type ' + (isPre ? 'them' : 'it') + ' below' + (isPre ? ', or add it now and fix it later with Edit details.' : '.');
      }
      if (verdict.status === 'choose' || missing) {
        $fetchError.classList.add('fetch-error--info');
        $fetchError.hidden = false;
      } else {
        $fetchError.classList.remove('fetch-error--info');
        $fetchError.hidden = true;
      }
      $fetchLoading.hidden = true;
      $albumPreview.hidden = false;
      $submitBtn.disabled  = false;
      refreshSearchSelectionUI(); // button label + "not out yet" note, same as a search pick
    } catch {
      if (seq !== lookupSeq) return; // stale failure — don't flash an error for it
      $fetchLoading.hidden = true;
      $fetchError.textContent = 'Couldn\'t find that album — check the link and try again.';
      $fetchError.hidden = false;
    }
  }, delay);
}

// A row of "Artist · date" buttons; picking one calls onPick. Used while adding
// a pasted link and in the Edit details sheet.
function renderSuggestionButtons(container, choices, onPick) {
  container.replaceChildren();
  for (const c of choices) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'suggest-btn';
    b.setAttribute('aria-pressed', 'false');
    b.textContent = c.artist + (c.date ? ` · ${formatReleaseDate(c.date)}` : '');
    b.addEventListener('click', () => {
      container.querySelectorAll('.suggest-btn').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      onPick(c);
    });
    container.appendChild(b);
  }
  container.hidden = !choices.length;
}

function clearSearchSelection() {
  selectSeq++;
  redirectToPre = false;
  fetchedAlbum = null;
  $submitBtn.disabled = true;
  $preOffer.hidden = true;
  $preOfferBtn.setAttribute('aria-pressed', 'false');
  setAddButtonLabel();
  for (const radio of $searchResults.querySelectorAll('input:checked')) radio.checked = false;
}

function setAddButtonLabel() {
  const isVinyl = currentView === 'vinyl' && !redirectToPre;
  const isPre = !isVinyl && (
    (fetchedAlbum && isPreReleaseResult(fetchedAlbum)) ||
    currentView === 'prerelease' || redirectToPre
  );
  $submitBtn.textContent = isVinyl ? (onGotSide() ? 'Add to Got' : 'Add to Get') : isPre ? 'Add to Pre-Releases' : 'Add to Shelf';
}

function resetSearchUI() {
  clearTimeout(searchTimer);
  searchAbort?.abort();
  searchSeq++;
  selectSeq++;
  redirectToPre = false;
  searchShown = [];
  $searchInput.value = '';
  $searchResults.replaceChildren();
  $searchResults.hidden = true;
  $searchResults.removeAttribute('aria-busy');
  $preOffer.hidden = true;
  $preOfferBtn.setAttribute('aria-pressed', 'false');
  $searchHint.hidden = false;
  setSearchStatus('');
  clearLinkUI();
  updatePreNote(false);
}

// The one input: a Spotify link is looked up, anything else is searched.
function onSearchInput() {
  clearTimeout(searchTimer);
  searchAbort?.abort();
  const seq = ++searchSeq;
  clearSearchSelection();
  clearLinkUI();
  const raw = $searchInput.value.trim();
  const link = raw.match(SPOTIFY_LINK_RE);

  if (link || /^https?:\/\//i.test(raw)) {
    // A link (or something that's clearly meant to be one) — never search for URL text.
    searchShown = [];
    $searchResults.replaceChildren();
    $searchResults.hidden = true;
    $searchHint.hidden = true;
    setSearchStatus('');
    updatePreNote(true);
    if (link) startLinkLookup(link[0]);
    else {
      $fetchError.textContent = 'That doesn\'t look like a Spotify album link.';
      $fetchError.hidden = false;
    }
    return;
  }

  updatePreNote(false);
  if (raw.length < SEARCH_MIN_CHARS) {
    searchShown = [];
    $searchResults.replaceChildren();
    $searchResults.hidden = true;
    $searchHint.hidden = false;
    setSearchStatus('');
    return;
  }
  $searchHint.hidden = true;
  if (!$searchResults.hidden) $searchResults.setAttribute('aria-busy', 'true');
  searchTimer = setTimeout(() => runSearch(raw, seq), SEARCH_DEBOUNCE_MS);
}

async function runSearch(q, seq) {
  const abort = new AbortController();
  searchAbort = abort;
  const timeout = setTimeout(() => abort.abort(), 10000);
  setSearchStatus('Searching…', { loading: true });
  try {
    const results = await spotifySearchAlbums(q, abort.signal);
    if (seq !== searchSeq) return;
    renderSearchResults(results, q);
  } catch (err) {
    if (seq !== searchSeq) return; // superseded by newer typing (an abort we caused)
    $searchResults.removeAttribute('aria-busy');
    searchShown = [];
    $searchResults.replaceChildren();
    $searchResults.hidden = true;
    setSearchStatus(
      err.status === 429 ? 'Spotify is busy right now — try again in a few seconds, or paste a Spotify link above.'
                         : 'Couldn\'t search Spotify. Check your connection and try again, or paste a Spotify link above.',
      { error: true, retry: true }
    );
  } finally {
    clearTimeout(timeout);
  }
}

function renderSearchResults(results, q) {
  searchShown = results;
  $searchResults.removeAttribute('aria-busy');
  $searchResults.replaceChildren();
  if (!results.length) {
    $searchResults.hidden = true;
    setSearchStatus(`No albums or EPs found for “${q}”. You can also paste a Spotify link into the box above.`);
    return;
  }
  setSearchStatus(`${results.length} result${results.length === 1 ? '' : 's'}. Select one to add.`);

  const today = localISODate();
  results.forEach((r, i) => {
    const existing = findExistingIn(albums, r);
    const notOut = isPreRelease(r.releaseDate, r.spotifyUrl);

    const row = document.createElement('label');
    row.className = 'search-row';

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'searchResult';
    radio.value = String(i);
    radio.className = 'search-row__radio visually-hidden';
    radio.disabled = !!existing && !(onGotSide() && !existing.got); // on Got you can pick one that's on your Shelf, Archive or Get
    radio.setAttribute('aria-label', [r.title, r.artist, r.year, existing && `already in ${albumLocation(existing)}`].filter(Boolean).join(', ')); // without the link's words

    const body = document.createElement('div');
    body.className = 'search-row__body';

    const art = document.createElement('div');
    art.className = 'search-row__art';
    if (r.thumb) {
      const img = document.createElement('img');
      img.src = r.thumb;
      img.alt = '';
      img.loading = 'lazy';
      img.width = 64;
      img.height = 64;
      img.decoding = 'async';
      art.appendChild(img);
    } else {
      art.textContent = '♪';
    }

    const meta = document.createElement('div');
    meta.className = 'search-row__meta';
    meta.innerHTML =
      `<div class="search-row__title">${esc(r.title)}</div>` +
      `<div class="search-row__artist">${esc(r.artist)}</div>` +
      `<div class="search-row__foot">` +
      (notOut && r.releaseDate && r.releaseDate > today
        ? `<div class="search-row__year search-row__year--soon">Out ${esc(formatReleaseDate(r.releaseDate))}</div>`
        : (r.year ? `<div class="search-row__year">${esc(r.year)}</div>` : '')) +
      `</div>`;

    // Spotify's terms ask for a link back to each album shown. Tapping it opens Spotify
    // and doesn't select the row. Albums already in the Archive or Get Physical get none, as
    // those are only for listening to once they're back on the Shelf.
    const leftShelf = !!existing && ['Archive', 'Get Physical', 'Got'].includes(albumLocation(existing));
    if (SPOTIFY_URL_OK.test(r.spotifyUrl) && !leftShelf) {
      const link = document.createElement('a');
      link.className = 'search-row__link';
      link.href = r.spotifyUrl;
      link.textContent = 'Open on Spotify';
      link.setAttribute('aria-label', `Open ${r.title} on Spotify`);
      link.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        window.location.href = toSpotifyUri(r.spotifyUrl);
      });
      meta.lastElementChild.appendChild(link);
    }

    body.append(art, meta);
    if (existing) {
      const where = onGotSide() && existing.got ? 'Got' : albumLocation(existing);
      const added = document.createElement('div');
      added.className = 'search-row__added';
      added.innerHTML =
        `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>` +
        `<span><span class="visually-hidden">Already in </span>${esc(where)}</span>`;
      body.appendChild(added);
    }
    row.append(radio, body);
    $searchResults.appendChild(row);
  });
  $searchResults.hidden = false;
}

// A pick: resolve it through the same lookup the paste-a-link flow uses so
// reissue/pre-save release dates are corrected, then arm the Add button.
async function selectSearchResult(r) {
  const seq = ++selectSeq;
  redirectToPre = false;
  fetchedAlbum = null;
  $submitBtn.disabled = true;
  $preOffer.hidden = true;
  $searchInput.blur(); // dismiss the keyboard so the Add button is reachable
  clearLinkUI(); // a previous pick's date box and notices
  setSearchStatus('Checking release date…', { loading: true });

  let data = null;
  try {
    data = await Promise.race([
      fetchSpotifyAlbum(r.id, r.spotifyUrl),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000)),
    ]);
    // Not out yet and no trustworthy date (a reissue)? MusicBrainz may know it.
    if (data?.notYetOut && !data.releaseDate) {
      await Promise.race([resolveDetails(data), new Promise(res => setTimeout(res, 12000))]);
    }
  } catch {}
  if (seq !== selectSeq) return;

  fetchedAlbum = {
    title:       data?.title || r.title,
    artist:      data?.artist || r.artist,
    art:         data?.art ?? r.art,
    spotifyUrl:  data?.spotifyUrl || r.spotifyUrl,
    year:        data ? data.year : r.year,
    // With a lookup result, its date is the one to believe (null = unknown, even
    // if the search listing showed an old one for a reissue).
    releaseDate: data ? (data.releaseDate ?? null) : r.releaseDate,
    label:       data?.label ?? null,
    notYetOut:   !!data?.notYetOut,
  };
  if (fetchedAlbum.notYetOut && !fetchedAlbum.releaseDate) {
    // Let the person add the date now.
    $releaseDateField.classList.add('visible');
    $releaseDateInput.value = '';
    $fetchError.textContent = 'Release date not found — add it here, or later with Edit details.';
    $fetchError.classList.add('fetch-error--info');
    $fetchError.hidden = false;
  }
  setSearchStatus(`${searchShown.length} result${searchShown.length === 1 ? '' : 's'}. ${fetchedAlbum.title} selected.`);
  refreshSearchSelectionUI();
  $submitBtn.disabled = false;
}

// Destination note / Pre-Releases offer for the current pick.
function refreshSearchSelectionUI() {
  setAddButtonLabel();
  if (!fetchedAlbum) { $preOffer.hidden = true; return; }
  const notOut = isPreReleaseResult(fetchedAlbum);
  const when = fetchedAlbum.releaseDate ? ` — it releases on ${formatReleaseDate(fetchedAlbum.releaseDate)}` : '';
  if (!notOut || currentView === 'prerelease' || onGotSide()) { $preOffer.hidden = true; return; }
  $preOffer.hidden = false;
  if (currentView === 'vinyl') {
    $preOfferText.textContent = `This one isn't out yet${when}.`;
    $preOfferBtn.hidden = false;
    $preOfferBtn.setAttribute('aria-pressed', String(redirectToPre));
  } else {
    // Shelf tab: existing rule already routes unreleased albums to Pre-Releases.
    $preOfferText.textContent = `This one isn't out yet${when}, so it will be added to Pre-Releases.`;
    $preOfferBtn.hidden = true;
  }
}

function bindSearchEvents() {
  $searchInput.addEventListener('input', onSearchInput);
  $searchInput.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // don't submit the form from the search box
    const q = $searchInput.value.trim();
    const link = q.match(SPOTIFY_LINK_RE);
    if (link) {                       // skip the debounce for a pasted link
      clearTimeout(linkTimer);
      if (!fetchedAlbum && $albumPreview.hidden) startLinkLookup(link[0], 0);
      return;
    }
    if (/^https?:\/\//i.test(q) || q.length < SEARCH_MIN_CHARS) return;
    clearTimeout(searchTimer);
    searchAbort?.abort();
    runSearch(q, ++searchSeq);
  });
  $searchRetry.addEventListener('click', () => {
    const q = $searchInput.value.trim();
    if (q.length < SEARCH_MIN_CHARS) return;
    searchAbort?.abort();
    runSearch(q, ++searchSeq);
  });
  $searchResults.addEventListener('change', e => {
    const radio = e.target.closest?.('input[name="searchResult"]');
    if (radio?.checked) selectSearchResult(searchShown[parseInt(radio.value, 10)]);
  });
  $preOfferBtn.addEventListener('click', () => {
    redirectToPre = !redirectToPre;
    $preOfferBtn.setAttribute('aria-pressed', String(redirectToPre));
    setAddButtonLabel();
  });
}

// ─── Edit details sheet ───────────────────────────────────────────────────────
// Type an album's artist and release date, or let MusicBrainz suggest them.
let editingId = null;

function openEditDetails(id, choices = null) {
  const a = albums.find(x => x.id === id);
  if (!a) return;
  editingId = id;
  $editAlbumName.textContent = a.title;
  $editArtist.value = a.artist || '';
  $editDate.value = /^\d{4}-\d{2}-\d{2}$/.test(a.releaseDate || '') ? a.releaseDate : '';
  setEditStatus('');
  showEditSuggestions(choices);
  $editSheet.hidden = false;
  $overlay.classList.add('visible');
  requestAnimationFrame(() => requestAnimationFrame(() => $editSheet.classList.add('open')));
  setTimeout(() => (choices?.length ? $editSuggestions.querySelector('button') : $editArtist)?.focus(), 60);
}

function closeEditDetails() {
  editingId = null;
  $editSheet.classList.remove('open');
  $overlay.classList.remove('visible');
  setTimeout(() => { if (!editingId) $editSheet.hidden = true; }, 340);
}

function setEditStatus(text, error = false) {
  $editStatus.textContent = text;
  $editStatus.classList.toggle('is-error', error);
}

function showEditSuggestions(choices) {
  renderSuggestionButtons($editSuggestions, choices || [], c => {
    $editArtist.value = c.artist;
    const d = usableReleaseDate(c.date);
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) $editDate.value = d;
  });
  $editSuggestWrap.hidden = !(choices && choices.length);
}

async function findEditSuggestions() {
  const a = albums.find(x => x.id === editingId);
  if (!a) return;
  const id = editingId;
  $editFind.disabled = true;
  setEditStatus('Searching MusicBrainz…');
  const candidates = await searchMusicBrainz(a.title, $editArtist.value.trim());
  $editFind.disabled = false;
  if (editingId !== id) return;
  if (candidates === null) { setEditStatus('Couldn\'t reach MusicBrainz. Check your connection, or type the details in.', true); return; }
  const r = chooseAlbumDetails(a.title, $editArtist.value.trim(), candidates, { expectUnreleased: !!a.preRelease });
  const choices = r.status === 'match' ? [r.pick] : r.status === 'choose' ? r.choices : [];
  showEditSuggestions(choices);
  setEditStatus(choices.length ? 'Tap the right one to fill the boxes, then Save.' : 'No match found. Type the details in.');
}

function saveEditDetails(e) {
  e.preventDefault();
  const a = albums.find(x => x.id === editingId);
  if (!a) { closeEditDetails(); return; }
  const changed = applyDetailsEdit(a, { artist: $editArtist.value, releaseDate: $editDate.value });
  if (changed) {
    save();
    if (a.preRelease) checkPreReleases(); // a date now in the past may move it to the Shelf
    render();
    showToast('Saved');
  }
  closeEditDetails();
}

// ─── Modal ────────────────────────────────────────────────────────────────────
function openModal() {
  resetForm();                        // clear stale state; lands on the search view
  $modal.hidden = false;
  $overlay.classList.add('visible');
  requestAnimationFrame(() => requestAnimationFrame(() => $modal.classList.add('open')));
  setTimeout(() => $searchInput.focus(), 60);
}

function closeModal() {
  $modal.classList.remove('open');
  $overlay.classList.remove('visible');
  setTimeout(() => {
    $modal.hidden = true;
    resetForm();
  }, 340);
}

function resetForm() {
  lookupSeq++; // cancel any lookup still in flight so it can't repopulate the form
  $form.reset();
  fetchedAlbum         = null;
  $albumPreview.hidden = true;
  $previewArt.removeAttribute('src'); // clear old artwork so it can't flash on reopen
  $previewArt.hidden   = true;
  $previewTitle.textContent  = '';
  $previewArtist.textContent = '';
  $fetchError.hidden   = true;
  $fetchError.classList.remove('fetch-error--info');
  $fetchLoading.hidden = true;
  $artistField.classList.remove('visible');
  $artistInput.value = '';
  $releaseDateField.classList.remove('visible');
  $releaseDateInput.value = '';
  $submitBtn.disabled    = true;
  resetSearchUI();
  // Default label matches the tab the modal was opened from — was hardcoded
  // to 'Add to Shelf' regardless of view, so it showed the wrong destination
  // the whole time you were typing a URL, only correcting itself once a
  // lookup succeeded and the currentView-aware logic in onSubmit's preview
  // path took over.
  setAddButtonLabel();
}

// ─── Submit ───────────────────────────────────────────────────────────────────
function onSubmit(e) {
  e.preventDefault();
  if (!fetchedAlbum) return;

  const isVinyl = currentView === 'vinyl' && !redirectToPre;
  // Mirror the same logic as the URL lookup — opening from Pre-Releases tab forces pre-release.
  const isPre = !isVinyl && (isPreReleaseResult(fetchedAlbum) || currentView === 'prerelease' || redirectToPre);

  // Adding to Got something LPQ already has: mark that one, don't make a second copy.
  const toGot = isVinyl && onGotSide();
  if (toGot) {
    const existing = findExistingIn(albums, { ...fetchedAlbum, id: extractAlbumId(fetchedAlbum.spotifyUrl || '') || '-' });
    if (existing) {
      if (existing.got) showToast(`${existing.title} is already in Got`);
      else changePhysical(existing.id, a => markGot(a, settings.preferredFormat, a.vinyl ? Date.now() : null), `Added ${existing.title} to Got`);
      closeModal();
      return;
    }
  }

  // Shelf-full guard only applies to albums going onto the shelf.
  if (!isPre && !isVinyl && albums.filter(a => !a.archived && !a.preRelease && !a.detached).length >= settings.shelfSize) {
    showToast(settings.shelfSize < 20
      ? 'Shelf full — raise the limit in Settings or remove an album'
      : 'Shelf full — remove an album to make room');
    return;
  }
  // The artist / date boxes appear when something is missing (and always on Pre-Releases). When
  // they're showing, what's typed in them wins, so a correction actually sticks.
  const artistShown = $artistField.classList.contains('visible');
  const dateShown = $releaseDateField.classList.contains('visible');
  const artist = artistShown ? ($artistInput.value.trim() || fetchedAlbum.artist || '') : (fetchedAlbum.artist || '');
  const typedDate = dateShown ? ($releaseDateInput.value || null) : null;
  const releaseDate = dateShown ? (typedDate ?? fetchedAlbum.releaseDate) : fetchedAlbum.releaseDate;
  const album = {
    id:          uid(),
    title:       fetchedAlbum.title,
    artist:      artist,
    art:         fetchedAlbum.art,
    // Vinyl-only adds are a shopping list, not a streaming shortcut — the
    // Spotify URL was only needed to look up title/art/year just now.
    spotifyUrl:  isVinyl ? null : fetchedAlbum.spotifyUrl,
    year:        fetchedAlbum.year ?? (releaseDate ? releaseDate.slice(0, 4) : null),
    releaseDate: releaseDate,
    label:       fetchedAlbum.label ?? null,
    addedAt:     Date.now(),
    vinyl:       isVinyl,
    detached:    isVinyl,
    archived:    false,
    preRelease:  isPre,
  };
  if (!isPre && !isVinyl) album.shelfSince = album.addedAt;
  if (toGot) markGot(album, settings.preferredFormat, null); // owned already, so no date

  albums.unshift(album);
  save();
  render();
  // Say where it went when that isn't the tab you're looking at.
  const landed = isPre ? 'Pre-Releases' : isVinyl ? 'Get Physical' : 'Shelf';
  const here   = currentView === 'prerelease' ? 'Pre-Releases' : currentView === 'vinyl' ? 'Get Physical' : 'Shelf';
  if (isPre && !album.releaseDate) showToast(`Added ${album.title} to Pre-Releases — add its release date with Edit details`);
  else if (landed !== here) showToast(`Added ${album.title} to ${landed}`);
  closeModal();
}

// ─── Utils ────────────────────────────────────────────────────────────────────

'use strict';
// LPQ's rules: everything here is plain logic with no screen code, so it can be
// tested on its own (tests/logic.test.mjs) and is loaded before app.js.
// Functions that read app state take it as a parameter; a few default to the
// live `settings` object that app.js defines.

const MAX_ALBUMS = 20; // hard ceiling; user limit is settings.shelfSize

const SETTINGS_DEFAULTS = {
  archiveOnRemove: true,
  shelfSize:       12,
  shopUrl:         'https://towerrecords.ie/search?q=',
  archiveView:     'mosaic', // 'mosaic' | 'list'
  preferredFormat: 'Vinyl', // 'Vinyl' | 'CD' — appended verbatim to the Buy search query
};

// Backup (export / import) limits and the rules for what an import may contain.
const BACKUP_VERSION    = 1;
const BACKUP_MAX_BYTES  = 300 * 1024 * 1024; // photos of owned records make up nearly all of it
const PHOTO_MAX_CHARS   = 3 * 1024 * 1024;   // one photo as text; LPQ keeps its own well under this
const BACKUP_MAX_ALBUMS = 2000;
const DAY_MS            = 24 * 60 * 60 * 1000;
const BACKUP_NUDGE_MS        = 30 * DAY_MS; // remind when the last backup is this old...
const BACKUP_FIRST_NUDGE_MS  = 3 * DAY_MS;  // ...or this soon after install if there never was one
const BACKUP_NUDGE_REPEAT_MS = 7 * DAY_MS;  // and then no more than once a week
const SPOTIFY_URL_OK = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z]+\/)?(?:album|prerelease)\/[A-Za-z0-9]+/;

// Promote pre-release albums whose release date has now passed.
// Only acts when we have a confirmed release date — albums with no date stay
// in Pre-Releases until the date is known (backfill) or they're manually moved.
//
// A released album with no room on the shelf does NOT archive immediately.
// It stays in Pre-Releases — fully interactive (Wikipedia, Buy on Vinyl,
// Move to Shelf, Archive, Remove all still work) except the Spotify tap
// shortcut, which is disabled — showing a "Shelf Full" badge instead of the
// release date. a.shelfFullSince marks when this waiting period began. On
// every check: if shelf room has since opened up, it promotes to the shelf
// immediately; if 7 days pass with the shelf still full, it archives for
// good (and stays archived regardless of shelf room after that).
const SHELF_FULL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

function uid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

// Local calendar date as YYYY-MM-DD. All release-date logic must use this,
// never toISOString() — UTC's date can differ from the device's, which made
// pre-releases promote a day early (e.g. a July 17 midnight release in Ireland
// is 2026-07-16T23:00:00Z in UTC).
function localISODate(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Returns true if the album should live in the Pre-Releases section.
// Checks release date (if known) OR the Spotify URL path (/prerelease/).
function isPreRelease(releaseDate, spotifyUrl, today = localISODate()) {
  // A confirmed past/present date means it's been released — beats URL pattern
  if (releaseDate) {
    const parts = releaseDate.split('-');
    const pastYear = parts.length === 1 && parseInt(parts[0]) <= parseInt(today.slice(0, 4));
    const pastDate = parts.length > 1 && releaseDate <= today;
    if (pastYear || pastDate) return false;
  }
  // No confirmed past date — URL pattern is the next best signal
  if (spotifyUrl && spotifyUrl.includes('/prerelease/')) return true;
  if (!releaseDate) return false;
  return true; // has a date and it's confirmed future (checked above)
}

// Format a Spotify release_date for display (e.g. "15 Jun 2025")
function formatReleaseDate(dateStr) {
  if (!dateStr) return '';
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const parts = dateStr.split('-');
  if (parts.length === 3) {
    return `${parseInt(parts[2])} ${months[parseInt(parts[1]) - 1]} ${parts[0]}`;
  }
  if (parts.length === 2) {
    return `${months[parseInt(parts[1]) - 1]} ${parts[0]}`;
  }
  return parts[0];
}

function extractAlbumId(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const i = parts.findIndex(p => p === 'album' || p === 'prerelease');
    if (i !== -1 && parts[i + 1]) return parts[i + 1].split('?')[0];
  } catch {}
  return null;
}

// Convert a Spotify web URL or existing URI to the spotify: URI scheme.
// Prerelease URLs stay as https:// — spotify:album:ID doesn't work for
// unreleased content; the https URL triggers universal links on mobile.
function toSpotifyUri(url) {
  if (!url) return url;
  if (url.startsWith('spotify:')) return url;
  if (url.includes('/prerelease/')) return url; // universal link, handled by Spotify app
  try {
    const { pathname } = new URL(url);
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length >= 2) return `spotify:${parts[0]}:${parts[1]}`;
  } catch {}
  return url;
}

function normAlbumKey(s) {
  return (s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function albumLocation(a) {
  if (a.archived) return 'Archive';
  if (a.preRelease) return 'Pre-Releases';
  if (a.detached && a.got) return 'Got';
  if (a.vinyl || a.detached) return 'Get Physical';
  return 'Shelf';
}

function albumSection(a) {
  return a.archived ? 'archive' : a.preRelease ? 'prerelease' : (a.vinyl || a.detached) ? 'vinyl' : 'shelf';
}

// Albums and EPs only. Spotify labels EPs "single", so a "single" with 4+
// tracks is kept as an EP; real singles (1-3 tracks) are dropped.
function isAlbumOrEp(item) {
  if (item.album_type === 'album' || item.album_type === 'compilation') return true;
  return item.album_type === 'single' && (item.total_tracks || 0) >= 4;
}

function toSearchResult(item) {
  return {
    id:          item.id,
    title:       item.name,
    artist:      (item.artists || []).map(a => a.name).join(', '),
    thumb:       item.images?.[1]?.url ?? item.images?.[0]?.url ?? null,
    art:         item.images?.[0]?.url ?? null,
    spotifyUrl:  item.external_urls?.spotify ?? `https://open.spotify.com/album/${item.id}`,
    releaseDate: item.release_date ?? null,
    year:        item.release_date ? item.release_date.slice(0, 4) : null,
  };
}

// A backup is just text, so treat it as untrusted: keep only known fields with
// the right types, and only accept genuine Spotify / https addresses — album
// links are opened when tapped, so an arbitrary string must never get in.
function cleanStr(v, max) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }

function sanitizeAlbum(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanStr(raw.title, 300);
  if (!title) return null;
  const album = {
    id:          cleanStr(raw.id, 80) || uid(),
    title,
    artist:      cleanStr(raw.artist, 300),
    art:         typeof raw.art === 'string' && /^https:\/\//.test(raw.art) && raw.art.length <= 2000 ? raw.art : null,
    spotifyUrl:  typeof raw.spotifyUrl === 'string' && SPOTIFY_URL_OK.test(raw.spotifyUrl) && raw.spotifyUrl.length <= 500 ? raw.spotifyUrl : null,
    year:        /^\d{4}$/.test(String(raw.year ?? '')) ? String(raw.year) : null,
    releaseDate: /^\d{4}(-\d{2}(-\d{2})?)?$/.test(String(raw.releaseDate ?? '')) ? String(raw.releaseDate) : null,
    label:       typeof raw.label === 'string' ? raw.label.trim().slice(0, 200) : null, // '' = looked up, no match
    addedAt:     Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now(),
    vinyl:       raw.vinyl === true && raw.got !== true, // wanted or owned, never both
    detached:    raw.detached === true,
    archived:    raw.archived === true,
    preRelease:  raw.preRelease === true,
  };
  if (Number.isFinite(raw.shelfFullSince)) album.shelfFullSince = raw.shelfFullSince;
  if (Number.isFinite(raw.shelfSince)) album.shelfSince = raw.shelfSince;
  if (Number.isFinite(raw.coverRetryAt)) album.coverRetryAt = raw.coverRetryAt;
  if (raw.freeText === true) album.freeText = true;
  if (raw.got === true) {
    album.got = true;
    album.gotFormat = GOT_FORMATS.includes(raw.gotFormat) ? raw.gotFormat : GOT_FORMATS[0];
    album.gotAt = Number.isFinite(raw.gotAt) ? raw.gotAt : null;
    if (typeof raw.photo === 'string' && PHOTO_ID_OK.test(raw.photo)) album.photo = raw.photo;
  }
  return album;
}

function sanitizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const size = Math.round(Number(r.shelfSize));
  return {
    archiveOnRemove: typeof r.archiveOnRemove === 'boolean' ? r.archiveOnRemove : SETTINGS_DEFAULTS.archiveOnRemove,
    shelfSize:       Number.isFinite(size) && size >= 1 && size <= MAX_ALBUMS ? size : SETTINGS_DEFAULTS.shelfSize,
    shopUrl:         typeof r.shopUrl === 'string' && /^https?:\/\/\S+$/i.test(r.shopUrl.trim()) ? r.shopUrl.trim().slice(0, 500) : SETTINGS_DEFAULTS.shopUrl,
    archiveView:     ['mosaic', 'list'].includes(r.archiveView) ? r.archiveView : SETTINGS_DEFAULTS.archiveView,
    preferredFormat: ['Vinyl', 'CD'].includes(r.preferredFormat) ? r.preferredFormat : SETTINGS_DEFAULTS.preferredFormat,
  };
}

function parseBackup(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { throw new Error('That file isn\'t a readable backup.'); }
  if (!obj || obj.app !== 'LPQ' || !Array.isArray(obj.albums)) throw new Error('That doesn\'t look like an LPQ backup.');
  if (Number(obj.backupVersion) > BACKUP_VERSION) throw new Error('That backup was made by a newer version of LPQ. Update the app first.');
  if (obj.albums.length > BACKUP_MAX_ALBUMS) throw new Error('That backup is too large to import.');
  const seenIds = new Set();
  const imported = [];
  let skipped = 0;
  for (const raw of obj.albums) {
    const a = sanitizeAlbum(raw);
    if (!a) { skipped++; continue; }
    if (seenIds.has(a.id)) a.id = uid();
    seenIds.add(a.id);
    imported.push(a);
  }
  if (!imported.length && obj.albums.length) throw new Error('None of the albums in that file could be read.');
  return { albums: imported, photos: sanitizePhotos(obj.photos, imported), settings: sanitizeSettings(obj.settings), skipped, exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : null };
}

function describeBackup(b) {
  const n = { shelf: 0, vinyl: 0, prerelease: 0, archive: 0 };
  for (const a of b.albums) n[albumSection(a)]++;
  const got = b.albums.filter(a => a.got).length; // these are also counted in the tab they're on
  const photos = Object.keys(b.photos || {}).length;
  const when = b.exportedAt && !isNaN(new Date(b.exportedAt)) ? ` Saved ${formatReleaseDate(localISODate(new Date(b.exportedAt)))}.` : '';
  return `${b.albums.length} album${b.albums.length === 1 ? '' : 's'}: ${n.shelf} on Shelf, ${n.vinyl} on Get Physical, ${n.prerelease} in Pre-Releases, ${n.archive} in Archive.${got ? ` ${got} in Got${photos ? `, ${photos} with your own photo` : ''}.` : ''}${when}` +
    (b.skipped ? ` ${b.skipped} unreadable entr${b.skipped === 1 ? 'y' : 'ies'} will be left out.` : '');
}


// Vinyl wishlist: large square artwork on the left, artist/title/year beside.
// Buy and Remove live in the long-press menu (same pattern as the shelf).
// Your record shop's search page for an album, in your preferred format. Shared
// by the long-press "Buy on …" action and the tap on Get Physical artwork.
function shopSearchUrl(a, cfg = settings) {
  const base   = cfg.shopUrl || SETTINGS_DEFAULTS.shopUrl;
  const format = cfg.preferredFormat || SETTINGS_DEFAULTS.preferredFormat;
  return base + encodeURIComponent([a.artist, a.title, format].filter(Boolean).join(' '));
}

// ─── Time on the shelf ────────────────────────────────────────────────────────
// When the album's current stay on the shelf began. `shelfSince` is recorded
// whenever an album moves onto the shelf (promotion, Move to Shelf, restore).
// Without it the best estimate is when it was added — or its release day if
// that came later, i.e. it waited in Pre-Releases first.
function shelfStart(a) {
  if (Number.isFinite(a.shelfSince)) return a.shelfSince;
  if (!Number.isFinite(a.addedAt)) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(a.releaseDate || '');
  const released = m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : 0;
  return Math.max(a.addedAt, released);
}

// "3 weeks on shelf": completed weeks, counted in local calendar days.
function shelfAgeText(a, now = Date.now()) {
  const start = shelfStart(a);
  if (start === null) return '';
  const day = t => { const d = new Date(t); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000; };
  const weeks = Math.floor(Math.max(0, day(now) - day(start)) / 7);
  return weeks < 1 ? 'Less than a week on shelf' : `${weeks} week${weeks === 1 ? '' : 's'} on shelf`;
}

// ─── Vinted ───────────────────────────────────────────────────────────────────
function vintedSearchUrl(a, cfg = settings) {
  const format = cfg.preferredFormat || SETTINGS_DEFAULTS.preferredFormat;
  return 'https://www.vinted.ie/catalog?search_text=' + encodeURIComponent([a.artist, a.title, format].filter(Boolean).join(' '));
}

// Android: ask for the Vinted app (package fr.vinted) by name, and fall back to
// the same search on the website if it isn't installed.
function vintedIntentUrl(webUrl) {
  return 'intent://' + webUrl.replace(/^https:\/\//, '') +
    '#Intent;scheme=https;package=fr.vinted;S.browser_fallback_url=' + encodeURIComponent(webUrl) + ';end';
}

// ─── Pre-release promotion (the rule behind checkPreReleases in app.js) ────────
// Mutates `albums` in place. Returns which albums were promoted to the shelf so
// the caller can move them to the front once the loop is over.
function applyPreReleaseRules(albums, shelfSize, now = Date.now(), today = localISODate()) {
  let changed = false;
  const promotedIds = [];
  for (const a of albums) {
    if (!a.preRelease) continue;
    // Never auto-promote if we don't have a date to check against
    if (!a.releaseDate && !a.spotifyUrl?.includes('/prerelease/')) continue;
    if (isPreRelease(a.releaseDate, a.spotifyUrl, today)) continue; // not released yet

    const shelfFull = albums.filter(
      x => !x.archived && !x.preRelease && !x.detached
    ).length >= shelfSize;

    if (!shelfFull) {
      // Room available — promote straight to the shelf, whether this is the
      // first time we've noticed it released or it's been waiting a while.
      a.preRelease = false;
      a.shelfSince = now;
      delete a.shelfFullSince;
      changed = true;
      promotedIds.push(a.id);
    } else if (!a.shelfFullSince) {
      // First time we've seen it released with no room — start the 7-day
      // clock. Stays in Pre-Releases with the "Shelf Full" badge.
      a.shelfFullSince = now;
      changed = true;
    } else if (now - a.shelfFullSince >= SHELF_FULL_GRACE_MS) {
      // Grace period elapsed and still no room — archive it for good.
      a.preRelease = false;
      a.archived   = true;
      delete a.shelfFullSince;
      changed = true;
    }
    // else: still within the grace window and shelf still full — leave as-is.
  }
  return { changed, promotedIds };
}

// ─── Get and Got ──────────────────────────────────────────────────────────────
// Get Physical has two sides: Get (the wishlist, `vinyl`) and Got (records owned, `got`,
// with `gotFormat` and `gotAt`, which is null for something owned already). Neither moves
// an album off the Shelf or out of the Archive; `detached` means it is on neither of those.
const GOT_FORMATS = ['Vinyl', 'CD'];

function markGot(a, format, at) {
  Object.assign(a, { vinyl: false, got: true, gotFormat: GOT_FORMATS.includes(format) ? format : GOT_FORMATS[0], gotAt: at ?? null });
}

function clearGot(a) { delete a.got; delete a.gotFormat; delete a.gotAt; delete a.photo; }

function moveBackToGet(a) { clearGot(a); a.vinyl = true; }

// Newest first; records owned before LPQ knew about them follow, latest added first.
function gotAlbums(albums) {
  return albums.filter(a => a.got).sort((x, y) => (y.gotAt || 0) - (x.gotAt || 0) || (y.addedAt || 0) - (x.addedAt || 0));
}

function gotText(a) {
  const when = a.gotAt ? new Date(a.gotAt).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' }) : '';
  return [a.gotFormat, when].filter(Boolean).join(' · ');
}

// Leaves the Shelf or Archive but stays on Get Physical. No streaming link is kept.
function detachAlbum(a) {
  Object.assign(a, { archived: false, preRelease: false, detached: true, spotifyUrl: null });
  delete a.ghostUntil;
  delete a.shelfFullSince;
}

// ─── Photos of owned records ──────────────────────────────────────────────────
// An album in Got may carry `photo`, the id of a picture kept in the browser's database
// (app.js). A new picture always gets a new id, so the same id is always the same picture.
const PHOTO_ID_OK = /^ph-[\w-]{1,80}$/;
const PHOTO_PREFIX = 'data:image/jpeg;base64,';

function usedPhotoIds(...lists) {
  return new Set(lists.flat().map(a => a?.photo).filter(Boolean));
}

// From a backup file: only real JPEG text, and only for albums in that file.
function sanitizePhotos(raw, albums) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const id of usedPhotoIds(albums)) {
    const v = Object.hasOwn(raw, id) ? raw[id] : null;
    if (typeof v !== 'string' || v.length > PHOTO_MAX_CHARS || !v.startsWith(PHOTO_PREFIX)) continue;
    const body = v.slice(PHOTO_PREFIX.length);
    if (body && !/[^A-Za-z0-9+/=]/.test(body)) out[id] = v;
  }
  return out;
}

// Pictures nothing points to any more. Kept for a day so Undo always works, and never
// cleared when the album list is empty, in case it failed to load.
function stalePhotoIds(records, albums, snapshotAlbums, now = Date.now()) {
  if (!albums.length) return [];
  const used = usedPhotoIds(albums, snapshotAlbums || []);
  return records.filter(r => !used.has(r.id) && now - (r.at || 0) > DAY_MS).map(r => r.id);
}

// The size of a whole picture once its longer side is at most `max`. Never enlarged.
function fitWithin(w, h, max) {
  const scale = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

// ─── Duplicates and import merging ────────────────────────────────────────────
// Already in the collection (any tab, archive included)? Match on Spotify id,
// or on title + artist since Get Physical entries store no URL.
function findExistingIn(list, r) {
  const key = normAlbumKey(r.title) + '|' + normAlbumKey(r.artist);
  return list.find(a =>
    (a.spotifyUrl && extractAlbumId(a.spotifyUrl) === r.id) ||
    (normAlbumKey(a.title) + '|' + normAlbumKey(a.artist)) === key
  ) || null;
}

// Add only what isn't owned already (same Spotify album, or same title + artist).
// Pushes onto `existing` and may change `a.id` / `a.archived` on the incoming
// albums. A full shelf can't take more, so extras are parked in Archive.
function mergeAlbums(existing, incoming, shelfSize) {
  const key = a => normAlbumKey(a.title) + '|' + normAlbumKey(a.artist);
  const ids = new Set(existing.map(a => a.spotifyUrl && extractAlbumId(a.spotifyUrl)).filter(Boolean));
  const keys = new Set(existing.map(key));
  const usedIds = new Set(existing.map(a => a.id));
  let onShelf = existing.filter(a => albumSection(a) === 'shelf').length;
  let added = 0, dupes = 0, toArchive = 0;
  for (const a of incoming) {
    const sid = a.spotifyUrl && extractAlbumId(a.spotifyUrl);
    if ((sid && ids.has(sid)) || keys.has(key(a))) { dupes++; continue; }
    if (usedIds.has(a.id)) a.id = uid();
    if (albumSection(a) === 'shelf') {
      if (onShelf >= shelfSize) { a.archived = true; toArchive++; } else onShelf++;
    }
    if (sid) ids.add(sid);
    keys.add(key(a)); usedIds.add(a.id);
    existing.push(a);
    added++;
  }
  return { added, dupes, toArchive };
}

// ─── Unreleased albums, as Spotify's official data shows them ─────────────────
// Until a release drops, most of its tracks carry restrictions.reason ===
// 'market'. A reissue can already have a catalog entry whose release_date is the
// ORIGINAL recording's date, so that date must not be believed.
function tracksSuggestUnreleased(items) {
  if (!Array.isArray(items) || !items.length) return false;
  const restricted = items.filter(t => t?.restrictions?.reason === 'market').length;
  return restricted * 2 > items.length;
}

// The release date to trust: a past date on an album that is clearly not out yet is dropped.
function trustedReleaseDate(releaseDate, notYetOut, today = localISODate()) {
  if (!releaseDate) return null;
  if (notYetOut && !isPreRelease(releaseDate, null, today)) return null;
  return releaseDate;
}

// Should this lookup result go to Pre-Releases?
function isPreReleaseResult(r, today = localISODate()) {
  return !!r.notYetOut || isPreRelease(r.releaseDate, r.spotifyUrl, today);
}

// ─── Finding artist and date from MusicBrainz ─────────────────────────────────
// A date that can safely be written: a full date, or a month/year strictly in
// the future (a partial date for the current month would count as released).
function usableReleaseDate(date, today = localISODate()) {
  if (typeof date !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  if (/^\d{4}-\d{2}$/.test(date)) return date > today.slice(0, 7) ? date : null;
  if (/^\d{4}$/.test(date)) return date > today.slice(0, 4) ? date : null;
  return null;
}

// Could a MusicBrainz date still be in the future? Unknown dates might be.
function dateMayBeFuture(date, today = localISODate()) {
  if (!date) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date >= today;
  if (/^\d{4}-\d{2}$/.test(date)) return date >= today.slice(0, 7);
  if (/^\d{4}$/.test(date)) return date >= today.slice(0, 4);
  return false;
}

// Decide what to do with MusicBrainz candidates for an album we know the title of.
//   match  : exactly one sensible candidate (safe to fill in automatically)
//   choose : several (let the person pick)
//   none   : nothing sensible (leave it alone)
// Only exact title matches count, singles and "Various Artists" are ignored, a
// known artist must agree, and for a not-yet-released album only candidates that
// could still be in the future are considered — so an older record with the
// same name can't be picked by mistake.
function chooseAlbumDetails(title, knownArtist, candidates, { today = localISODate(), expectUnreleased = false } = {}) {
  const wantTitle = normAlbumKey(title);
  const wantArtist = normAlbumKey(knownArtist);
  let list = (candidates || []).filter(c =>
    c && c.title && c.artist &&
    normAlbumKey(c.title) === wantTitle &&
    normAlbumKey(c.artist) !== 'various artists' &&
    c.primaryType !== 'Single'
  );
  if (wantArtist) {
    list = list.filter(c => { const got = normAlbumKey(c.artist); return got === wantArtist || got.includes(wantArtist) || wantArtist.includes(got); });
  }
  if (expectUnreleased) list = list.filter(c => dateMayBeFuture(c.date, today));
  const seen = new Set();
  list = list.filter(c => { const k = normAlbumKey(c.artist) + '|' + (c.date || ''); if (seen.has(k)) return false; seen.add(k); return true; });
  if (!list.length) return { status: 'none' };
  if (list.length === 1) return { status: 'match', pick: list[0] };
  list.sort((a, b) => (expectUnreleased ? (a.date || '9').localeCompare(b.date || '9') : (b.score || 0) - (a.score || 0)));
  return { status: 'choose', choices: list.slice(0, 4) };
}

// Fill only what is empty (never overwrite what the person or Spotify supplied).
function fillMissingDetails(a, pick, today = localISODate()) {
  let changed = false;
  if (!a.artist && pick.artist) { a.artist = pick.artist; changed = true; }
  const date = usableReleaseDate(pick.date, today);
  if (!a.releaseDate && date) {
    a.releaseDate = date;
    if (!a.year) a.year = date.slice(0, 4);
    changed = true;
  }
  return changed;
}

// The Edit details sheet: artist and release date typed by the person.
// A changed artist means any record label found for the old one is wrong, so it is looked up again.
function applyDetailsEdit(a, { artist, releaseDate }) {
  const newArtist = cleanStr(artist, 300);
  const newDate = /^\d{4}-\d{2}-\d{2}$/.test(releaseDate || '') ? releaseDate : null;
  let changed = false;
  if (newArtist !== (a.artist || '')) { a.artist = newArtist; a.label = null; changed = true; }
  if (newDate !== (a.releaseDate || null)) {
    a.releaseDate = newDate;
    if (newDate) a.year = newDate.slice(0, 4);
    changed = true;
  }
  return changed;
}

// ─── Free covers for albums that have left the Shelf ─────────────────────────────────────────
// Spotify's artwork may only be kept for a while, so once an album is only in the Archive or
// only on Get Physical its cover is swapped for one from the Cover Art Archive (found through
// MusicBrainz). The swap itself is in app.js; the rules for what and when are here.
const FREE_COVER_PREFIX = 'https://coverartarchive.org/';
const COVER_RETRY_NO_MATCH_MS = 30 * 24 * 60 * 60 * 1000;
const COVER_RETRY_NO_IMAGE_MS = 24 * 60 * 60 * 1000;

const isFreeCover = a => typeof a?.art === 'string' && a.art.startsWith(FREE_COVER_PREFIX);

// null for anything that isn't a MusicBrainz ID, so nothing odd can end up in an image address.
function freeCoverUrl(mbid) {
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(mbid || '') ? `${FREE_COVER_PREFIX}release-group/${mbid}/front-500` : null;
}

// Archived, or kept only on Get Physical. An album still on the Shelf or in Pre-Releases doesn't count.
const hasLeftShelf = a => !!(a && a.title && (a.archived || a.detached));

function coversDue(albums, now = Date.now()) {
  return albums.filter(a => hasLeftShelf(a) && !isFreeCover(a) && !(a.coverRetryAt > now));
}

function coverProgress(albums) {
  const left = albums.filter(hasLeftShelf);
  const swapped = left.filter(isFreeCover).length;
  const unmatched = left.filter(a => !isFreeCover(a) && a.coverRetryAt);
  const texts = left.filter(a => isFreeCover(a) && a.freeText).length;
  return { total: left.length, swapped, unmatched, waiting: left.length - swapped - unmatched.length, texts };
}

// The same goes for the artist, title and date: once an album has a free cover we know which
// MusicBrainz album it is (the ID is in the cover's address), so its public-domain details
// replace Spotify's. `freeText` marks the ones that are done.
const freeCoverId = a => (isFreeCover(a) && /\/release-group\/([0-9a-f-]{36})\//i.exec(a.art)?.[1].toLowerCase()) || null;
const textsDue = albums => albums.filter(a => hasLeftShelf(a) && !a.freeText && freeCoverId(a));

// MusicBrainz uses typographic quotes and hyphens, which shop searches may not understand.
const plainPunctuation = s => (s || '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2010\u2011]/g, '-').trim();

function applyFreeText(a, pick) {
  const title = plainPunctuation(pick?.title), artist = plainPunctuation(pick?.artist);
  if (!title || !artist) return false;
  const date = /^\d{4}(-\d{2}(-\d{2})?)?$/.test(pick.date || '') ? pick.date : null;
  Object.assign(a, { title, artist, releaseDate: date, year: date ? date.slice(0, 4) : null, freeText: true });
  return true;
}

// Matching for covers is looser than chooseAlbumDetails: a cover for "Album" is right for
// "Album (Deluxe Edition)" too. Versions that are different records keep their name,
// e.g. "(Live)" or "(Someone's Version)".
const EDITION_WORDS = /\b(deluxe|remaster(ed)?|expanded|anniversary|bonus|reissued?|edition|explicit|mono|stereo)\b/i;

function stripEdition(title) {
  let t = (title || '').trim();
  for (;;) {
    const m = t.match(/^(.+?)\s*[([]([^()[\]]*)[)\]]$/) || t.match(/^(.+)\s[-–—]\s(.+)$/);
    if (!m || !EDITION_WORDS.test(m[2]) || /\blive\b/i.test(m[2])) return t;
    t = m[1].trim();
  }
}

const coverKey = s => normAlbumKey((s || '').replace(/&/g, ' and ')) || (s || '').trim().toLowerCase(); // titles in other scripts have no a-z key
const artistKey = s => coverKey(s).split(' ').filter(w => w !== 'and').join(' ');
const withoutEp = k => k.replace(/ ep$/, '');
const withoutYears = k => k.replace(/ \d{4} \d{4}$/, ''); // "Live Recordings 2003–2009"
const SOUNDTRACK_END = /\s*[-–—:([]*\s*\boriginal\s+(motion picture\s+|film\s+|television\s+)?(soundtrack|score)[)\]]*$/i;

// The album's own title without edition wording, a record label's series number such as
// "(Some Label No. 3)", or "Original Soundtrack".
function plainTitle(title) {
  const t = stripEdition(title).replace(/\s*\([^()]*\w\s+No\.?\s*\d+\)$/i, '');
  return t.replace(SOUNDTRACK_END, '').trim() || t;
}

// One letter added, missing, different or swapped with its neighbour. Only for longer names.
function oneTypoApart(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const x = a.slice(i), y = b.slice(i);
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1) ||
    (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}

// What to ask MusicBrainz, each only if the one before finds nothing: the plain title; "&" and
// "and" swapped with just the first-named artist; then the title alone, for artists listed there
// under another name or script (chooseCoverMatch still checks the artist).
function coverQueries(title, artist) {
  const t = plainTitle(title).replace(/\s+EP$/i, '');
  const a = (artist || '').trim();
  const t2 = t.includes('&') ? t.replace(/\s*&\s*/g, ' and ') : t.replace(/\s+and\s+/gi, ' & ');
  const a2 = a.split(',')[0].trim();
  const list = [{ title: t, artist: a }];
  if (t2 !== t || a2 !== a) list.push({ title: t2, artist: a2 });
  if (a) list.push({ title: t, artist: '' });
  return list;
}

// { status: 'match'|'choose'|'none', pick? }. The year only settles a tie, such as two self-titled albums.
function chooseCoverMatch(title, artist, year, candidates) {
  const want = withoutYears(coverKey(stripEdition(title)));
  const wantPlain = withoutYears(coverKey(plainTitle(title)));
  const isSoundtrack = SOUNDTRACK_END.test(stripEdition(title));
  const wantArtist = artistKey(artist);
  const wantVarious = /^various( artists)?$/.test(wantArtist);
  const sameArtist = got => !wantArtist || (!!got && (` ${got} `.includes(` ${wantArtist} `) || ` ${wantArtist} `.includes(` ${got} `)));
  let list = (candidates || []).filter(c => {
    if (!c || !c.id || !c.title || !c.artist || c.primaryType === 'Single') return false;
    const by = artistKey(c.artist);
    const isVarious = by === 'various artists';
    if (isVarious !== wantVarious) return false;
    if (!isVarious && ![by, ...(c.artistAliases || []).map(artistKey)].some(sameArtist) && !oneTypoApart(by, wantArtist)) return false;
    const got = withoutYears(coverKey(stripEdition(c.title)));
    if (got === wantPlain && (!isSoundtrack || (c.secondaryTypes || []).includes('Soundtrack'))) return true;
    return got === want || got === `${want} by ${by}` || (c.primaryType === 'EP' && withoutEp(got) === withoutEp(want));
  });
  list = list.filter((c, i) => list.findIndex(x => x.id === c.id) === i);
  const narrow = test => { const kept = list.filter(test); if (kept.length) list = kept; };
  if (list.length > 1) narrow(c => coverKey(c.title) === coverKey(title));
  if (list.length > 1 && year) narrow(c => (c.date || '').slice(0, 4) === String(year));
  if (!list.length) return { status: 'none' };
  return list.length === 1 ? { status: 'match', pick: list[0] } : { status: 'choose' };
}

// Tests for logic.js (LPQ's rules). Run with:  npm test
// logic.js is a plain browser script, so it's loaded here the same way a page
// would load it: evaluated in a fresh context with only what a browser provides.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const NAMES = [
  'SETTINGS_DEFAULTS', 'MAX_ALBUMS', 'SHELF_FULL_GRACE_MS', 'BACKUP_VERSION', 'BACKUP_MAX_ALBUMS',
  'uid', 'localISODate', 'isPreRelease', 'formatReleaseDate', 'extractAlbumId', 'toSpotifyUri',
  'normAlbumKey', 'albumLocation', 'albumSection', 'isAlbumOrEp', 'toSearchResult', 'cleanStr',
  'sanitizeAlbum', 'sanitizeSettings', 'parseBackup', 'describeBackup', 
  'shopSearchUrl', 'shelfStart', 'shelfAgeText', 'vintedSearchUrl', 'vintedIntentUrl', 'applyPreReleaseRules', 'tracksSuggestUnreleased', 'trustedReleaseDate', 'isPreReleaseResult', 'usableReleaseDate', 'dateMayBeFuture', 'chooseAlbumDetails', 'fillMissingDetails', 'applyDetailsEdit', 'findExistingIn', 'mergeAlbums', 'stripEdition', 'coverQueries', 'chooseCoverMatch', 'isFreeCover', 'freeCoverUrl', 'hasLeftShelf', 'coversDue', 'coverProgress', 'freeCoverId', 'textsDue', 'applyFreeText', 'markGot', 'clearGot', 'moveBackToGet', 'gotAlbums', 'gotText', 'detachAlbum', 'usedPhotoIds', 'sanitizePhotos', 'stalePhotoIds', 'fitWithin',
];
const src = fs.readFileSync(new URL('../logic.js', import.meta.url), 'utf8');
// Run in this process's own context so objects it creates compare cleanly in assertions.
const L = vm.runInThisContext(`${src}\n({ ${NAMES.join(', ')} })`, { filename: 'logic.js' });

const DAY = 24 * 60 * 60 * 1000;
const TODAY = '2026-10-17';
const album = (o = {}) => ({
  id: Math.random().toString(36).slice(2), title: 'T', artist: 'A', art: null, spotifyUrl: null, year: null,
  releaseDate: null, label: null, addedAt: 1, vinyl: false, detached: false, archived: false, preRelease: false, ...o,
});
const pre = (o = {}) => album({ preRelease: true, releaseDate: '2026-10-01', ...o });

// ─── dates ─────────────────────────────────────────────────────────────────────
test('isPreRelease: dates', () => {
  assert.equal(L.isPreRelease('2026-10-16', null, TODAY), false, 'yesterday is released');
  assert.equal(L.isPreRelease('2026-10-17', null, TODAY), false, 'today is released');
  assert.equal(L.isPreRelease('2026-10-18', null, TODAY), true, 'tomorrow is not');
  assert.equal(L.isPreRelease('2027-01-22', null, TODAY), true);
  assert.equal(L.isPreRelease(null, null, TODAY), false, 'no date and no pre-release link');
});

test('isPreRelease: pre-release links and past dates', () => {
  const pr = 'https://open.spotify.com/prerelease/abc';
  assert.equal(L.isPreRelease(null, pr, TODAY), true, 'a /prerelease/ link with no date is a pre-release');
  assert.equal(L.isPreRelease('2027-01-01', pr, TODAY), true);
  assert.equal(L.isPreRelease('2026-01-01', pr, TODAY), false, 'a confirmed past date beats the link');
  assert.equal(L.isPreRelease('1996-06-10', 'https://open.spotify.com/album/abc', TODAY), false);
});

test('isPreRelease: year-only and month-only dates', () => {
  assert.equal(L.isPreRelease('2026', null, TODAY), false);
  assert.equal(L.isPreRelease('2027', null, TODAY), true);
  assert.equal(L.isPreRelease('2026-10', null, TODAY), false);
  assert.equal(L.isPreRelease('2026-11', null, TODAY), true);
});

test('localISODate uses the local calendar day, not UTC', () => {
  assert.equal(L.localISODate(new Date(2026, 9, 5, 0, 30)), '2026-10-05');
  assert.equal(L.localISODate(new Date(2026, 11, 31, 23, 59)), '2026-12-31');
  assert.match(L.localISODate(), /^\d{4}-\d{2}-\d{2}$/);
});

test('formatReleaseDate', () => {
  assert.equal(L.formatReleaseDate('2026-11-13'), '13 Nov 2026');
  assert.equal(L.formatReleaseDate('2026-01-05'), '5 Jan 2026');
  assert.equal(L.formatReleaseDate('2026-11'), 'Nov 2026');
  assert.equal(L.formatReleaseDate('2026'), '2026');
  assert.equal(L.formatReleaseDate(''), '');
  assert.equal(L.formatReleaseDate(null), '');
});

// ─── links ─────────────────────────────────────────────────────────────────────
test('extractAlbumId', () => {
  assert.equal(L.extractAlbumId('https://open.spotify.com/album/4ZYnr7sAQw83pQxf0l72JB?si=abc'), '4ZYnr7sAQw83pQxf0l72JB');
  assert.equal(L.extractAlbumId('https://open.spotify.com/prerelease/3aEsud3bKKWoSOKqzsZewK?utm_source=x'), '3aEsud3bKKWoSOKqzsZewK');
  assert.equal(L.extractAlbumId('https://open.spotify.com/intl-fr/album/abc123'), 'abc123');
  assert.equal(L.extractAlbumId('https://open.spotify.com/artist/abc'), null);
  assert.equal(L.extractAlbumId('not a url'), null);
  assert.equal(L.extractAlbumId(''), null);
  assert.equal(L.extractAlbumId('https://open.spotify.com/album/'), null);
});

test('toSpotifyUri', () => {
  assert.equal(L.toSpotifyUri('https://open.spotify.com/album/abc?si=1'), 'spotify:album:abc');
  assert.equal(L.toSpotifyUri('spotify:album:abc'), 'spotify:album:abc');
  assert.equal(L.toSpotifyUri('https://open.spotify.com/prerelease/abc'), 'https://open.spotify.com/prerelease/abc');
  assert.equal(L.toSpotifyUri(null), null);
});

test('shopSearchUrl: shop, format, awkward names', () => {
  const cfg = { shopUrl: 'https://shop.test/s?q=', preferredFormat: 'CD' };
  assert.equal(L.shopSearchUrl({ artist: 'Hiroshi Yoshimura', title: 'Quiet Forest' }, cfg), 'https://shop.test/s?q=Hiroshi%20Yoshimura%20Quiet%20Forest%20CD');
  assert.equal(L.shopSearchUrl({ artist: 'Mr. Foo / Bar', title: 'Hymns & Raps' }, cfg), 'https://shop.test/s?q=Mr.%20Foo%20%2F%20Bar%20Hymns%20%26%20Raps%20CD');
  assert.equal(L.shopSearchUrl({ artist: '', title: 'Untitled' }, cfg), 'https://shop.test/s?q=Untitled%20CD', 'no artist: no stray space');
  assert.equal(L.shopSearchUrl({ artist: 'A', title: 'B' }, { shopUrl: '', preferredFormat: '' }),
    L.SETTINGS_DEFAULTS.shopUrl + 'A%20B%20' + L.SETTINGS_DEFAULTS.preferredFormat, 'blank settings fall back to defaults');
});

// ─── sections, search results, duplicates ──────────────────────────────────────
test('albumSection / albumLocation priority: archive > pre-release > get physical > shelf', () => {
  assert.equal(L.albumSection(album()), 'shelf');
  assert.equal(L.albumSection(album({ vinyl: true })), 'vinyl');
  assert.equal(L.albumSection(album({ detached: true })), 'vinyl');
  assert.equal(L.albumSection(album({ preRelease: true, vinyl: true })), 'prerelease');
  assert.equal(L.albumSection(album({ archived: true, preRelease: true, vinyl: true })), 'archive');
  assert.equal(L.albumLocation(album({ archived: true })), 'Archive');
  assert.equal(L.albumLocation(album({ preRelease: true })), 'Pre-Releases');
  assert.equal(L.albumLocation(album({ vinyl: true })), 'Get Physical');
  assert.equal(L.albumLocation(album()), 'Shelf');
});

test('isAlbumOrEp keeps albums and EPs, drops singles', () => {
  assert.equal(L.isAlbumOrEp({ album_type: 'album', total_tracks: 12 }), true);
  assert.equal(L.isAlbumOrEp({ album_type: 'album', total_tracks: 1 }), true);
  assert.equal(L.isAlbumOrEp({ album_type: 'compilation', total_tracks: 19 }), true);
  assert.equal(L.isAlbumOrEp({ album_type: 'single', total_tracks: 1 }), false);
  assert.equal(L.isAlbumOrEp({ album_type: 'single', total_tracks: 3 }), false);
  assert.equal(L.isAlbumOrEp({ album_type: 'single', total_tracks: 4 }), true, '4+ track "single" is an EP');
  assert.equal(L.isAlbumOrEp({ album_type: 'single', total_tracks: 6 }), true);
  assert.equal(L.isAlbumOrEp({ album_type: 'single' }), false);
  assert.equal(L.isAlbumOrEp({ album_type: 'appears_on', total_tracks: 9 }), false);
});

test('toSearchResult', () => {
  const r = L.toSearchResult({
    id: 'abc', name: 'Cala', album_type: 'album', release_date: '2019-08-09',
    artists: [{ name: 'Fionn Regan' }, { name: 'Guest' }],
    images: [{ url: 'big' }, { url: 'mid' }, { url: 'small' }],
    external_urls: { spotify: 'https://open.spotify.com/album/abc' },
  });
  assert.deepEqual(r, { id: 'abc', title: 'Cala', artist: 'Fionn Regan, Guest', thumb: 'mid', art: 'big', spotifyUrl: 'https://open.spotify.com/album/abc', releaseDate: '2019-08-09', year: '2019' });
  const bare = L.toSearchResult({ id: 'zzz', name: 'X', images: [{ url: 'only' }] });
  assert.equal(bare.thumb, 'only');
  assert.equal(bare.spotifyUrl, 'https://open.spotify.com/album/zzz');
  assert.equal(bare.year, null);
  assert.equal(bare.artist, '');
});

test('normAlbumKey ignores case, accents and punctuation', () => {
  assert.equal(L.normAlbumKey('Beyoncé — Lemonade!'), 'beyonce lemonade');
  assert.equal(L.normAlbumKey('  FIONN   regan '), 'fionn regan');
  assert.equal(L.normAlbumKey(null), '');
});

test('findExistingIn matches by Spotify id or by title + artist', () => {
  const list = [
    album({ id: '1', title: 'The End of History', artist: 'Fionn Regan', spotifyUrl: 'https://open.spotify.com/album/AAA111' }),
    album({ id: '2', title: 'Slow Hours EP', artist: 'Fionn Regan', vinyl: true, detached: true }),
  ];
  assert.equal(L.findExistingIn(list, { id: 'AAA111', title: 'Different Title', artist: 'Other' }), list[0], 'by id');
  assert.equal(L.findExistingIn(list, { id: 'x', title: 'slow hours ep', artist: 'FIONN REGAN' }), list[1], 'by title and artist, no URL stored');
  assert.equal(L.findExistingIn(list, { id: 'x', title: 'Slow Hours', artist: 'Fionn Regan' }), null);
  assert.equal(L.findExistingIn([], { id: 'x', title: 'A', artist: 'B' }), null);
});

// ─── pre-release promotion (this rule moves and archives albums on its own) ─────
const NOW = Date.UTC(2026, 9, 17, 12);
const rules = (albums, shelfSize = 12) => L.applyPreReleaseRules(albums, shelfSize, NOW, TODAY);

test('promotes a released pre-release when the shelf has room', () => {
  const a = pre({ id: 'a', shelfFullSince: NOW - DAY });
  const r = rules([a]);
  assert.equal(a.preRelease, false);
  assert.equal('shelfFullSince' in a, false);
  assert.deepEqual(r, { changed: true, promotedIds: ['a'] });
});

test('leaves unreleased pre-releases alone', () => {
  const a = pre({ releaseDate: '2026-10-23' });
  const r = rules([a]);
  assert.equal(a.preRelease, true);
  assert.equal(r.changed, false);
});

test('never promotes without a date, unless it is a /prerelease/ link with no date yet', () => {
  const noDate = pre({ releaseDate: null, spotifyUrl: 'https://open.spotify.com/album/abc' });
  const link = pre({ releaseDate: null, spotifyUrl: 'https://open.spotify.com/prerelease/abc' });
  const r = rules([noDate, link]);
  assert.equal(noDate.preRelease, true);
  assert.equal(link.preRelease, true);
  assert.equal(r.changed, false);
});

test('a full shelf starts a 7-day wait instead of archiving straight away', () => {
  const shelf = Array.from({ length: 12 }, () => album());
  const a = pre();
  const r = rules([...shelf, a], 12);
  assert.equal(a.preRelease, true);
  assert.equal(a.archived, false);
  assert.equal(a.shelfFullSince, NOW);
  assert.deepEqual(r, { changed: true, promotedIds: [] });
});

test('still waiting inside the 7 days: no change', () => {
  const shelf = Array.from({ length: 12 }, () => album());
  const a = pre({ shelfFullSince: NOW - 6 * DAY });
  const r = rules([...shelf, a], 12);
  assert.equal(r.changed, false);
  assert.equal(a.preRelease, true);
  assert.equal(a.shelfFullSince, NOW - 6 * DAY);
});

test('after 7 days with the shelf still full it is archived', () => {
  const shelf = Array.from({ length: 12 }, () => album());
  const a = pre({ shelfFullSince: NOW - 7 * DAY });
  const r = rules([...shelf, a], 12);
  assert.equal(a.preRelease, false);
  assert.equal(a.archived, true);
  assert.equal('shelfFullSince' in a, false);
  assert.equal(r.changed, true);
  assert.equal(L.SHELF_FULL_GRACE_MS, 7 * DAY);
});

test('room opening up during the wait promotes it instead', () => {
  const shelf = Array.from({ length: 11 }, () => album());
  const a = pre({ id: 'late', shelfFullSince: NOW - 3 * DAY });
  rules([...shelf, a], 12);
  assert.equal(a.preRelease, false);
  assert.equal(a.archived, false);
});

test('only albums actually on the shelf count towards the limit', () => {
  const others = [album({ archived: true }), album({ vinyl: true, detached: true }), album({ preRelease: true, releaseDate: '2099-01-01' })];
  const a = pre({ id: 'p' });
  rules([...others, a], 1);
  assert.equal(a.preRelease, false, 'archive, Get Physical and pre-releases do not fill the shelf');
});

test('two released pre-releases and one free slot: one promoted, one waits', () => {
  const shelf = Array.from({ length: 11 }, () => album());
  const first = pre({ id: 'first' }), second = pre({ id: 'second' });
  const r = rules([...shelf, first, second], 12);
  assert.equal(first.preRelease, false);
  assert.equal(second.preRelease, true);
  assert.equal(second.shelfFullSince, NOW);
  assert.deepEqual(r.promotedIds, ['first']);
});

// ─── import safety ─────────────────────────────────────────────────────────────
test('sanitizeAlbum keeps a good album and drops unknown fields', () => {
  const good = { id: 'g1', title: 'Cala', artist: 'Fionn Regan', art: 'https://i.scdn.co/image/x', spotifyUrl: 'https://open.spotify.com/album/5N1201PBNTiy1gj7b7sPsW',
    year: '2019', releaseDate: '2019-08-09', label: 'Label', addedAt: 1700000000000, vinyl: false, detached: false, archived: false, preRelease: false, extra: 'x', onclick: 'y' };
  const a = L.sanitizeAlbum(good);
  const { extra, onclick, ...expected } = good;
  assert.deepEqual(a, expected);
});

test('sanitizeAlbum rejects unsafe links', () => {
  for (const spotifyUrl of ['javascript:alert(1)//open.spotify.com/prerelease/abc', 'data:text/html,x', 'http://open.spotify.com/album/abc', 'https://evil.example/open.spotify.com/album/abc', 'https://open.spotify.com.evil.example/album/abc', 'spotify:album:abc']) {
    assert.equal(L.sanitizeAlbum({ title: 'T', spotifyUrl }).spotifyUrl, null, spotifyUrl);
  }
  for (const art of ['javascript:alert(1)', 'data:image/svg+xml,<svg onload=alert(1)>', 'http://i.scdn.co/x', '//i.scdn.co/x']) {
    assert.equal(L.sanitizeAlbum({ title: 'T', art }).art, null, art);
  }
  assert.equal(L.sanitizeAlbum({ title: 'T', spotifyUrl: 'https://open.spotify.com/prerelease/3aEsud3bKKWoSOKqzsZewK' }).spotifyUrl, 'https://open.spotify.com/prerelease/3aEsud3bKKWoSOKqzsZewK');
});

test('sanitizeAlbum enforces types and limits', () => {
  assert.equal(L.sanitizeAlbum({ title: '' }), null);
  assert.equal(L.sanitizeAlbum({ title: '   ' }), null);
  assert.equal(L.sanitizeAlbum({}), null);
  assert.equal(L.sanitizeAlbum(null), null);
  assert.equal(L.sanitizeAlbum('str'), null);
  const a = L.sanitizeAlbum({ title: 'T'.repeat(1000), artist: 'A'.repeat(1000), vinyl: 'true', archived: 1, preRelease: null, year: 'abcd', releaseDate: 'tomorrow', label: 12, addedAt: 'soon' });
  assert.equal(a.title.length, 300);
  assert.equal(a.artist.length, 300);
  assert.equal(a.vinyl, false);
  assert.equal(a.archived, false);
  assert.equal(a.preRelease, false);
  assert.equal(a.year, null);
  assert.equal(a.releaseDate, null);
  assert.equal(a.label, null);
  assert.equal(typeof a.addedAt, 'number');
  assert.ok(a.id.length > 0, 'an id is generated when missing');
});

test('sanitizeAlbum keeps meaningful values: empty label, numeric year, date precision, shelfFullSince', () => {
  assert.equal(L.sanitizeAlbum({ title: 'T', label: '' }).label, '', "'' means looked up, no match");
  assert.equal(L.sanitizeAlbum({ title: 'T', year: 2019 }).year, '2019');
  assert.equal(L.sanitizeAlbum({ title: 'T', releaseDate: '2019' }).releaseDate, '2019');
  assert.equal(L.sanitizeAlbum({ title: 'T', releaseDate: '2019-05' }).releaseDate, '2019-05');
  assert.equal(L.sanitizeAlbum({ title: 'T', shelfFullSince: 1700000000000 }).shelfFullSince, 1700000000000);
  assert.equal('shelfFullSince' in L.sanitizeAlbum({ title: 'T', shelfFullSince: 'x' }), false);
  assert.equal(L.sanitizeAlbum({ title: '<img src=x onerror=alert(1)>' }).title, '<img src=x onerror=alert(1)>', 'kept as text; the app escapes it when drawing');
});

test('sanitizeSettings falls back to defaults on bad input', () => {
  const D = L.SETTINGS_DEFAULTS;
  assert.deepEqual(L.sanitizeSettings(undefined), D);
  assert.deepEqual(L.sanitizeSettings('nope'), D);
  const s = L.sanitizeSettings({ shelfSize: 9999, shopUrl: 'javascript:alert(1)', archiveView: 'evil', preferredFormat: '<img>', archiveOnRemove: 'yes' });
  assert.deepEqual(s, D);
  assert.equal(L.sanitizeSettings({ shelfSize: 0 }).shelfSize, D.shelfSize);
  assert.equal(L.sanitizeSettings({ shelfSize: 4 }).shelfSize, 4);
  assert.equal(L.sanitizeSettings({ shelfSize: L.MAX_ALBUMS }).shelfSize, L.MAX_ALBUMS);
  assert.equal(L.sanitizeSettings({ shelfSize: L.MAX_ALBUMS + 1 }).shelfSize, D.shelfSize);
  assert.deepEqual(L.sanitizeSettings({ archiveOnRemove: false, shelfSize: 8, shopUrl: 'https://shop.test/s?q=', archiveView: 'list', preferredFormat: 'CD' }),
    { archiveOnRemove: false, shelfSize: 8, shopUrl: 'https://shop.test/s?q=', archiveView: 'list', preferredFormat: 'CD' });
});

test('parseBackup rejects things that are not LPQ backups', () => {
  const bad = (text, msg) => assert.throws(() => L.parseBackup(text), msg);
  bad('hello this is not json', /readable backup/);
  bad('', /readable backup/);
  bad(JSON.stringify({ app: 'Other', albums: [] }), /doesn't look like an LPQ backup/);
  bad(JSON.stringify({ app: 'LPQ', albums: 'nope' }), /doesn't look like an LPQ backup/);
  bad(JSON.stringify([1, 2, 3]), /doesn't look like an LPQ backup/);
  bad(JSON.stringify(null), /doesn't look like an LPQ backup/);
  bad(JSON.stringify({ app: 'LPQ', backupVersion: 99, albums: [{ title: 'A' }] }), /newer version/);
  bad(JSON.stringify({ app: 'LPQ', backupVersion: 1, albums: [{}, { title: '' }, 5, null] }), /None of the albums/);
  bad(JSON.stringify({ app: 'LPQ', backupVersion: 1, albums: new Array(L.BACKUP_MAX_ALBUMS + 1).fill({ title: 'x' }) }), /too large/);
});

test('parseBackup accepts an empty collection and counts unreadable entries', () => {
  assert.deepEqual(L.parseBackup(JSON.stringify({ app: 'LPQ', backupVersion: 1, albums: [] })).albums, []);
  const b = L.parseBackup(JSON.stringify({ app: 'LPQ', backupVersion: 1, albums: [{ title: 'One' }, null, { title: 'Two' }, 'x'] }));
  assert.equal(b.albums.length, 2);
  assert.equal(b.skipped, 2);
});

test('parseBackup gives duplicate ids a fresh id and sanitises settings', () => {
  const b = L.parseBackup(JSON.stringify({ app: 'LPQ', backupVersion: 1, settings: { shelfSize: 8, shopUrl: 'javascript:x' },
    albums: [{ id: 'same', title: 'A' }, { id: 'same', title: 'B' }] }));
  assert.equal(new Set(b.albums.map(a => a.id)).size, 2);
  assert.equal(b.settings.shelfSize, 8);
  assert.equal(b.settings.shopUrl, L.SETTINGS_DEFAULTS.shopUrl);
});

test('a backup round-trips without losing anything', () => {
  const albums = [
    album({ id: 'a', title: 'Cala', artist: 'Fionn Regan', art: 'https://i.scdn.co/image/x', spotifyUrl: 'https://open.spotify.com/album/5N1201PBNTiy1gj7b7sPsW', year: '2019', releaseDate: '2019-08-09', label: 'Label' }),
    album({ id: 'b', title: 'Slow Hours EP', vinyl: true, detached: true, label: '' }),
    album({ id: 'c', title: 'Waiting', preRelease: true, releaseDate: '2099-01-01', spotifyUrl: 'https://open.spotify.com/prerelease/3aEsud3bKKWoSOKqzsZewK', shelfFullSince: 5 }),
    album({ id: 'd', title: 'Old', archived: true, year: null }),
  ];
  const settings = { archiveOnRemove: false, shelfSize: 16, shopUrl: 'https://shop.test/s?q=', archiveView: 'list', preferredFormat: 'CD' };
  const back = L.parseBackup(JSON.stringify({ app: 'LPQ', backupVersion: 1, exportedAt: '2026-10-17T10:00:00Z', settings, albums }));
  assert.deepEqual(back.albums, albums);
  assert.deepEqual(back.settings, settings);
  assert.equal(back.skipped, 0);
});

test('describeBackup counts each section', () => {
  const text = L.describeBackup({ exportedAt: null, skipped: 0, albums: [
    album(), album(), album({ vinyl: true }), album({ preRelease: true }), album({ archived: true }) ] });
  assert.match(text, /^5 albums: 2 on Shelf, 1 on Get Physical, 1 in Pre-Releases, 1 in Archive\.$/);
  assert.match(L.describeBackup({ exportedAt: null, skipped: 2, albums: [album()] }), /^1 album: .* 2 unreadable entries will be left out\.$/);
});

// ─── import merge ──────────────────────────────────────────────────────────────
test('mergeAlbums skips albums you already own', () => {
  const existing = [
    album({ id: '1', title: 'The End of History', artist: 'Fionn Regan', spotifyUrl: 'https://open.spotify.com/album/AAA111' }),
    album({ id: '2', title: 'Cala', artist: 'Fionn Regan', archived: true }),
  ];
  const incoming = [
    album({ id: 'x1', title: 'Whatever', artist: 'Else', spotifyUrl: 'https://open.spotify.com/album/AAA111' }),   // same Spotify album
    album({ id: 'x2', title: 'cala', artist: 'FIONN  regan' }),                                                      // same title + artist
    album({ id: 'x3', title: 'Brand New', artist: 'Band' }),
    album({ id: 'x4', title: 'Brand New', artist: 'Band' }),                                                         // duplicate inside the file
  ];
  const r = L.mergeAlbums(existing, incoming, 12);
  assert.deepEqual(r, { added: 1, dupes: 3, toArchive: 0 });
  assert.equal(existing.length, 3);
  assert.equal(existing[2].title, 'Brand New');
});

test('mergeAlbums parks extras in Archive when the shelf is full', () => {
  const existing = [album({ id: 'e1' }), album({ id: 'e2' })];
  const incoming = Array.from({ length: 4 }, (_, i) => album({ id: 'n' + i, title: 'New ' + i, artist: 'B' + i }));
  const r = L.mergeAlbums(existing, incoming, 3);
  assert.deepEqual(r, { added: 4, dupes: 0, toArchive: 3 });
  assert.equal(existing.filter(a => L.albumSection(a) === 'shelf').length, 3);
  assert.equal(existing.filter(a => a.archived).length, 3);
});

test('mergeAlbums only counts shelf albums against the limit', () => {
  const existing = [album({ id: 'e1' })];
  const incoming = [
    album({ id: 'v', title: 'Wishlist', vinyl: true, detached: true }),
    album({ id: 'p', title: 'Soon', preRelease: true, releaseDate: '2099-01-01' }),
    album({ id: 'a', title: 'Old', archived: true }),
    album({ id: 's', title: 'Shelf one' }),
  ];
  const r = L.mergeAlbums(existing, incoming, 2);
  assert.deepEqual(r, { added: 4, dupes: 0, toArchive: 0 });
  assert.equal(existing.find(a => a.id === 's').archived, false);
});

test('mergeAlbums gives clashing ids a fresh id', () => {
  const existing = [album({ id: 'same', title: 'Mine' })];
  const incoming = [album({ id: 'same', title: 'Theirs', artist: 'Else' })];
  L.mergeAlbums(existing, incoming, 12);
  assert.equal(new Set(existing.map(a => a.id)).size, 2);
});

test('uid returns unique ids', () => {
  const ids = new Set(Array.from({ length: 200 }, () => L.uid()));
  assert.equal(ids.size, 200);
});

// ─── time on the shelf ─────────────────────────────────────────────────────────
const local = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();

test('shelfAgeText counts completed weeks by calendar day', () => {
  const a = album({ shelfSince: local(2026, 10, 1, 23) });
  assert.equal(L.shelfAgeText(a, local(2026, 10, 1, 23)), 'Less than a week on shelf');
  assert.equal(L.shelfAgeText(a, local(2026, 10, 7)), 'Less than a week on shelf');
  assert.equal(L.shelfAgeText(a, local(2026, 10, 8, 0)), '1 week on shelf');
  assert.equal(L.shelfAgeText(a, local(2026, 10, 14)), '1 week on shelf');
  assert.equal(L.shelfAgeText(a, local(2026, 10, 15)), '2 weeks on shelf');
  assert.equal(L.shelfAgeText(a, local(2026, 12, 3)), '9 weeks on shelf', 'across a clock change');
  assert.equal(L.shelfAgeText(a, local(2026, 9, 1)), 'Less than a week on shelf', 'never negative');
});

test('shelfStart: recorded date wins, else added date, or release day if later', () => {
  assert.equal(L.shelfStart(album({ shelfSince: 500, addedAt: 100 })), 500);
  assert.equal(L.shelfStart(album({ addedAt: local(2026, 10, 1), releaseDate: '2020-01-01' })), local(2026, 10, 1));
  assert.equal(L.shelfStart(album({ addedAt: local(2026, 10, 1), releaseDate: '2026-10-23' })), local(2026, 10, 23, 0));
  assert.equal(L.shelfStart(album({ addedAt: local(2026, 10, 1), releaseDate: '2027' })), local(2026, 10, 1));
  assert.equal(L.shelfStart({}), null);
  assert.equal(L.shelfAgeText({}), '');
});

test('promotion from Pre-Releases starts the shelf clock, and backups keep it', () => {
  const a = pre({ addedAt: 1 });
  rules([a]);
  assert.equal(a.shelfSince, NOW);
  assert.equal(L.sanitizeAlbum(a).shelfSince, NOW);
  assert.equal('shelfSince' in L.sanitizeAlbum({ title: 'T', shelfSince: 'x' }), false);
});

// ─── Vinted ────────────────────────────────────────────────────────────────────
test('vintedSearchUrl searches artist, title and preferred format', () => {
  assert.equal(L.vintedSearchUrl({ artist: 'Radiohead', title: 'Kid A' }, { preferredFormat: 'CD' }), 'https://www.vinted.ie/catalog?search_text=Radiohead%20Kid%20A%20CD');
  assert.equal(L.vintedSearchUrl({ artist: '', title: 'X' }, { preferredFormat: '' }), 'https://www.vinted.ie/catalog?search_text=X%20Vinyl');
});

test('vintedIntentUrl targets the Vinted app with a web fallback, and titles cannot break out', () => {
  const web = L.vintedSearchUrl({ artist: 'A;end #Intent;package=evil', title: 'B & C' }, { preferredFormat: 'Vinyl' });
  const intent = L.vintedIntentUrl(web);
  assert.ok(intent.startsWith('intent://www.vinted.ie/catalog?search_text='));
  assert.equal(intent.split('#').length, 2);
  assert.ok(intent.endsWith('#Intent;scheme=https;package=fr.vinted;S.browser_fallback_url=' + encodeURIComponent(web) + ';end'));
});

// ─── unreleased albums (official data only) ────────────────────────────────────
const tr = (...flags) => flags.map(f => (f ? { restrictions: { reason: 'market' } } : {}));

test('tracksSuggestUnreleased: most tracks restricted means not out yet', () => {
  assert.equal(L.tracksSuggestUnreleased(tr(false, true, true, true, true, true, true, true, true, true)), true, 'lead single playable, rest locked');
  assert.equal(L.tracksSuggestUnreleased(tr(true, true, true)), true);
  assert.equal(L.tracksSuggestUnreleased(tr(false, false, false)), false);
  assert.equal(L.tracksSuggestUnreleased(tr(true, false, false, false)), false, 'one region-locked track is not a pre-release');
  assert.equal(L.tracksSuggestUnreleased(tr(true, true, false, false)), false, 'exactly half is not "most"');
  assert.equal(L.tracksSuggestUnreleased([]), false);
  assert.equal(L.tracksSuggestUnreleased(undefined), false);
  assert.equal(L.tracksSuggestUnreleased([{ restrictions: { reason: 'explicit' } }]), false);
});

test('trustedReleaseDate drops a past date on a not-yet-out album (the reissue problem)', () => {
  assert.equal(L.trustedReleaseDate('1996-06-10', true, TODAY), null);
  assert.equal(L.trustedReleaseDate('2026-10-17', true, TODAY), null, 'today counts as out');
  assert.equal(L.trustedReleaseDate('2027-01-22', true, TODAY), '2027-01-22');
  assert.equal(L.trustedReleaseDate('1996-06-10', false, TODAY), '1996-06-10');
  assert.equal(L.trustedReleaseDate(null, true, TODAY), null);
});

test('isPreReleaseResult: not-yet-out flag, future date or /prerelease/ link', () => {
  assert.equal(L.isPreReleaseResult({ notYetOut: true, releaseDate: null, spotifyUrl: 'https://open.spotify.com/album/x' }, TODAY), true);
  assert.equal(L.isPreReleaseResult({ releaseDate: '2027-01-22' }, TODAY), true);
  assert.equal(L.isPreReleaseResult({ releaseDate: null, spotifyUrl: 'https://open.spotify.com/prerelease/x' }, TODAY), true);
  assert.equal(L.isPreReleaseResult({ releaseDate: '2019-01-01', spotifyUrl: 'https://open.spotify.com/album/x' }, TODAY), false);
  assert.equal(L.isPreReleaseResult({ releaseDate: null, spotifyUrl: null }, TODAY), false);
});

// ─── MusicBrainz matching ──────────────────────────────────────────────────────
const cand = (o = {}) => ({ id: 'm', title: 'Frogs In A Pond', artist: 'Surprise Chef', primaryType: 'Album', secondaryTypes: [], date: '2026-10-23', score: 100, ...o });
const T2 = '2026-10-10';

test('usableReleaseDate and dateMayBeFuture handle partial dates', () => {
  assert.equal(L.usableReleaseDate('2027-01-22', TODAY), '2027-01-22');
  assert.equal(L.usableReleaseDate('2026-11', TODAY), '2026-11');
  assert.equal(L.usableReleaseDate('2026-10', TODAY), null, 'this month would count as released');
  assert.equal(L.usableReleaseDate('2027', TODAY), '2027');
  assert.equal(L.usableReleaseDate('2026', TODAY), null);
  assert.equal(L.usableReleaseDate('soon', TODAY), null);
  assert.equal(L.usableReleaseDate(null, TODAY), null);
  assert.equal(L.dateMayBeFuture('2026-10-17', TODAY), true);
  assert.equal(L.dateMayBeFuture('2026-10-16', TODAY), false);
  assert.equal(L.dateMayBeFuture('2026-10', TODAY), true);
  assert.equal(L.dateMayBeFuture('2026-09', TODAY), false);
  assert.equal(L.dateMayBeFuture('2026', TODAY), true);
  assert.equal(L.dateMayBeFuture(null, TODAY), true, 'no date yet could be anything');
});

test('chooseAlbumDetails: one clear unreleased match is accepted', () => {
  const r = L.chooseAlbumDetails('frogs in a pond', '', [cand()], { today: T2, expectUnreleased: true });
  assert.equal(r.status, 'match');
  assert.equal(r.pick.artist, 'Surprise Chef');
});

test('chooseAlbumDetails: ignores singles, Various Artists, other titles and partial titles', () => {
  const list = [cand({ primaryType: 'Single' }), cand({ artist: 'Various Artists' }), cand({ title: 'Frogs In A Pond (Live)' }), cand({ title: 'Frogs' })];
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', '', list, { today: T2, expectUnreleased: true }).status, 'none');
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', '', [cand({ primaryType: 'EP' })], { today: T2, expectUnreleased: true }).status, 'match', 'EPs count');
});

test('chooseAlbumDetails: an older album with the same name is not picked for an unreleased one', () => {
  const old = cand({ artist: 'Some Old Band', date: '1994-03-01' });
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', '', [old], { today: T2, expectUnreleased: true }).status, 'none');
  const both = L.chooseAlbumDetails('Frogs In A Pond', '', [old, cand()], { today: T2, expectUnreleased: true });
  assert.equal(both.status, 'match');
  assert.equal(both.pick.artist, 'Surprise Chef');
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', '', [cand({ date: null })], { today: T2, expectUnreleased: true }).status, 'match', 'undated may still be upcoming');
});

test('chooseAlbumDetails: several matches mean the person chooses', () => {
  const list = [cand({ id: '1', artist: 'Band A', date: '2026-12-01' }), cand({ id: '2', artist: 'Band B', date: '2026-11-01' }), cand({ id: '3', artist: 'Band C', date: null })];
  const r = L.chooseAlbumDetails('Frogs In A Pond', '', list, { today: T2, expectUnreleased: true });
  assert.equal(r.status, 'choose');
  assert.deepEqual(r.choices.map(c => c.id), ['2', '1', '3'], 'soonest first, undated last');
  const many = Array.from({ length: 9 }, (_, i) => cand({ id: 'x' + i, artist: 'B' + i, date: `2027-0${(i % 9) + 1}-01` }));
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', '', many, { today: T2, expectUnreleased: true }).choices.length, 4);
});

test('chooseAlbumDetails: a known artist must agree', () => {
  const list = [cand({ artist: 'Surprise Chef' }), cand({ id: '2', artist: 'Other Band' })];
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', 'surprise chef', list, { today: T2, expectUnreleased: true }).pick.artist, 'Surprise Chef');
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', 'Nobody', list, { today: T2, expectUnreleased: true }).status, 'none');
  assert.equal(L.chooseAlbumDetails('X', 'Radiohead', [cand({ title: 'X', artist: 'Radiohead & Friends' })], {}).status, 'match', 'credit variations');
});

test('chooseAlbumDetails: duplicates collapse; released albums rank by score', () => {
  const same = [cand({ id: '1' }), cand({ id: '2' })];
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', '', same, { today: T2, expectUnreleased: true }).status, 'match');
  const rel = [cand({ id: 'a', artist: 'A', date: '2001-01-01', score: 90 }), cand({ id: 'b', artist: 'B', date: '1999-01-01', score: 100 })];
  assert.deepEqual(L.chooseAlbumDetails('Frogs In A Pond', '', rel, { today: T2 }).choices.map(c => c.id), ['b', 'a']);
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', '', [], { today: T2 }).status, 'none');
  assert.equal(L.chooseAlbumDetails('Frogs In A Pond', '', undefined, {}).status, 'none');
});

test('fillMissingDetails only fills what is empty and never writes an unsafe date', () => {
  const a = album({ artist: '', releaseDate: null, year: null });
  assert.equal(L.fillMissingDetails(a, { artist: 'Surprise Chef', date: '2026-10-23' }, T2), true);
  assert.deepEqual([a.artist, a.releaseDate, a.year], ['Surprise Chef', '2026-10-23', '2026']);
  const b = album({ artist: 'Mine', releaseDate: '2027-02-02', year: '2027' });
  assert.equal(L.fillMissingDetails(b, { artist: 'Other', date: '2026-10-23' }, T2), false);
  assert.deepEqual([b.artist, b.releaseDate], ['Mine', '2027-02-02']);
  const c = album({ artist: '', releaseDate: null });
  L.fillMissingDetails(c, { artist: 'X', date: '2026-10' }, TODAY);
  assert.equal(c.releaseDate, null, 'a this-month date would wrongly count as released');
  assert.equal(c.artist, 'X');
});

// ─── Edit details ──────────────────────────────────────────────────────────────
test('applyDetailsEdit: saves artist and date, re-checks the label, ignores bad dates', () => {
  const a = album({ artist: '', releaseDate: null, year: null, label: '' });
  assert.equal(L.applyDetailsEdit(a, { artist: '  Surprise Chef ', releaseDate: '2026-10-23' }), true);
  assert.deepEqual([a.artist, a.releaseDate, a.year, a.label], ['Surprise Chef', '2026-10-23', '2026', null]);
  assert.equal(L.applyDetailsEdit(a, { artist: 'Surprise Chef', releaseDate: '2026-10-23' }), false, 'nothing changed');
  a.label = 'Concord';
  L.applyDetailsEdit(a, { artist: 'Surprise Chef', releaseDate: '' });
  assert.equal(a.releaseDate, null, 'clearing the date works');
  assert.equal(a.label, 'Concord', 'label kept when the artist is unchanged');
  L.applyDetailsEdit(a, { artist: 'Someone Else', releaseDate: 'next week' });
  assert.equal(a.releaseDate, null, 'junk dates are ignored');
  assert.equal(a.label, null);
  L.applyDetailsEdit(a, { artist: 'x'.repeat(500), releaseDate: null });
  assert.equal(a.artist.length, 300);
});

// ─── Free covers ─────────────────────────────────────────────────────────────────
const MBID = '11111111-1111-4111-8111-111111111111';
const FREE = `https://coverartarchive.org/release-group/${MBID}/front-500`;

test('coversDue: only albums that have left the Shelf, not yet swapped, and not recently tried', () => {
  const list = [
    album({ title: 'On shelf' }), pre({ title: 'Coming' }),
    album({ title: 'On shelf and wishlist', vinyl: true }), pre({ title: 'Coming and wishlist', vinyl: true }),
    album({ title: 'Archived', archived: true }), album({ title: 'Archived wishlist', archived: true, vinyl: true }),
    album({ title: 'Wishlist only', vinyl: true, detached: true }),
    album({ title: 'Done', archived: true, art: FREE }),
    album({ title: 'Tried', archived: true, coverRetryAt: 2000 }), album({ title: 'Try again', archived: true, coverRetryAt: 500 }),
  ];
  assert.deepEqual(L.coversDue(list, 1000).map(a => a.title), ['Archived', 'Archived wishlist', 'Wishlist only', 'Try again']);
});

test('coverProgress: counts add up and names what was not found', () => {
  const p = L.coverProgress([album(), album({ archived: true, art: FREE }), album({ archived: true, art: 'https://i.scdn.co/x' }), album({ title: 'Lost', archived: true, coverRetryAt: 5 })]);
  assert.deepEqual([p.total, p.swapped, p.waiting, p.unmatched.map(a => a.title)], [3, 1, 1, ['Lost']]);
});

test('freeCoverUrl: only for a real MusicBrainz ID', () => {
  assert.equal(L.freeCoverUrl(MBID), FREE);
  for (const bad of ['', null, 'abc', `${MBID}/../x`, `x${MBID}`]) assert.equal(L.freeCoverUrl(bad), null);
  assert.equal(L.isFreeCover({ art: 'https://coverartarchive.org.evil.example/x' }), false);
});

test('textsDue: only albums that have left the Shelf with a free cover and are not done', () => {
  const list = [
    album({ title: 'Shelf', art: FREE }), album({ title: 'Due', archived: true, art: FREE }), album({ title: 'Wishlist only', vinyl: true, detached: true, art: FREE }),
    album({ title: 'Done', archived: true, art: FREE, freeText: true }), album({ title: 'Spotify cover', archived: true, art: 'https://i.scdn.co/x' }), album({ title: 'None', archived: true }),
  ];
  assert.deepEqual(L.textsDue(list).map(a => a.title), ['Due', 'Wishlist only']);
  assert.equal(L.freeCoverId(list[1]), MBID.toLowerCase());
  assert.deepEqual([L.coverProgress(list).swapped, L.coverProgress(list).texts], [3, 1]);
});

test('applyFreeText: replaces artist, title and date, and keeps everything else', () => {
  const a = album({ title: 'Made Up (Deluxe)', artist: 'Fake, Other', year: '2020', releaseDate: '2020-01-02', label: 'Some Label', spotifyUrl: 'https://open.spotify.com/album/x', archived: true, vinyl: true, art: FREE });
  const before = { ...a };
  assert.equal(L.applyFreeText(a, { title: 'Made \u201CUp\u201D Ain\u2019t', artist: 'Fake & Other', date: '1982-05' }), true);
  assert.deepEqual(a, { ...before, title: 'Made "Up" Ain\'t', artist: 'Fake & Other', year: '1982', releaseDate: '1982-05', freeText: true });
  assert.equal(L.sanitizeAlbum(a).freeText, true, 'survives a backup');
});

test('applyFreeText: no date clears the old one; a useless answer changes nothing', () => {
  const a = album({ year: '2020', releaseDate: '2020-01-02' });
  L.applyFreeText(a, { title: 'X', artist: 'Y', date: null });
  assert.deepEqual([a.year, a.releaseDate], [null, null]);
  const b = album({ title: 'Keep' }), copy = { ...b };
  for (const bad of [undefined, {}, { title: 'X', artist: '' }, { title: ' ', artist: 'Y' }]) assert.equal(L.applyFreeText(b, bad), false);
  assert.deepEqual(b, copy);
});

test('a backup keeps swapped covers and retry times', () => {
  const a = L.sanitizeAlbum(album({ archived: true, art: FREE, coverRetryAt: 123 }));
  assert.deepEqual([a.art, a.coverRetryAt], [FREE, 123]);
  assert.equal('coverRetryAt' in L.sanitizeAlbum(album({ coverRetryAt: 'soon' })), false);
});

// ─── Cover matching (looser than chooseAlbumDetails) ─────────────────────────────
const mbg = (id, title, artist, o = {}) => ({ id, title, artist, primaryType: 'Album', secondaryTypes: [], date: '2001-01-01', score: 100, ...o });
const coverOf = (title, artist, cands, year = '') => { const r = L.chooseCoverMatch(title, artist, year, cands); return r.pick?.id || r.status; };

test('stripEdition: drops edition wording only', () => {
  for (const t of ['Made Up (Deluxe Edition)', 'Made Up (2011 Remaster)', 'Made Up - Remastered', 'Made Up [Expanded]', 'Made Up (Deluxe) [2011 Remaster]']) assert.equal(L.stripEdition(t), 'Made Up', t);
  for (const t of ["Made Up (Someone's Version)", 'Made Up (Live)', 'Made Up (Live Deluxe Edition)', 'Made - Up', '(Deluxe)', 'Deluxe', '']) assert.equal(L.stripEdition(t), t, t);
});

test('chooseCoverMatch: finds the album despite edition, "&", EP and artist wording', () => {
  assert.equal(coverOf('Made Up (Deluxe Edition)', 'Fake Band', [mbg('a', 'Made Up', 'Fake Band')]), 'a');
  assert.equal(coverOf('Salt & Sand', 'Fake Band', [mbg('a', 'Salt and Sand', 'The Fake Band')]), 'a');
  assert.equal(coverOf('Made Up EP', 'Fake Band', [mbg('a', 'Made Up', 'Fake Band', { primaryType: 'EP' })]), 'a');
  assert.equal(coverOf('Made Up', 'Fake One, Fake Two', [mbg('a', 'Made Up', 'Fake One and Fake Two')]), 'a');
});

test('chooseCoverMatch: never settles for a different record', () => {
  assert.equal(coverOf('Made Up', 'Fake Band', [mbg('a', "Made Up (Someone's Version)", 'Fake Band')]), 'none');
  assert.equal(coverOf('Made Up', 'Fake Band', [mbg('a', 'Made Up (Live)', 'Fake Band')]), 'none');
  assert.equal(coverOf('Made Up EP', 'Fake Band', [mbg('a', 'Made Up', 'Fake Band')]), 'none', 'the album is not the EP');
  assert.equal(coverOf('Made Up', 'Air', [mbg('a', 'Made Up', 'Fairground')]), 'none', 'part of a word is not the artist');
  assert.equal(coverOf('Made Up', 'Fake Band', [mbg('a', 'Made Up', 'Fake Band', { primaryType: 'Single' })]), 'none');
  assert.equal(coverOf('夜', 'Fake Band', [mbg('a', '朝', 'Fake Band')]), 'none', 'other scripts are compared as written');
  assert.equal(coverOf('夜', 'Fake Band', [mbg('a', '夜', 'Fake Band')]), 'a');
});

test('chooseCoverMatch: the year settles a tie, otherwise it is left undecided', () => {
  const two = [mbg('a', 'Fake Band', 'Fake Band', { date: '1994-05-10' }), mbg('b', 'Fake Band', 'Fake Band', { date: '2001-05-15' })];
  assert.equal(coverOf('Fake Band', 'Fake Band', two, '2001'), 'b');
  assert.equal(coverOf('Fake Band', 'Fake Band', two, '2015'), 'choose');
  assert.equal(coverOf('Made Up', 'Fake Band', [mbg('a', 'Made Up (Deluxe)', 'Fake Band'), mbg('b', 'Made Up', 'Fake Band')]), 'b');
});

test('chooseCoverMatch: copes with other artist names, small typos, compilations and soundtracks', () => {
  assert.equal(coverOf('Made Up - 40th Anniversary', 'Fake 100', [mbg('x', 'Made Up', 'Made Up'), mbg('a', 'Made Up', 'Fake One Hundred', { artistAliases: ['Fake 100'] })]), 'a');
  assert.equal(coverOf('Made Up', 'Lola Naele', [mbg('a', 'Made Up', 'Lola Neale')]), 'a', 'two letters swapped');
  assert.equal(coverOf('Made, Up', 'Charlie abc', [mbg('a', 'Made, Up', 'Charli abc')]), 'a', 'one letter extra');
  assert.equal(coverOf('Made Up: Songs 1980-1990 (Some Label No. 3)', 'Various Artists', [mbg('a', 'Made Up: Songs 1980–1990', 'Various Artists')]), 'a');
  assert.equal(coverOf('Made Up Original Soundtrack', 'Fake Band', [mbg('a', 'Made Up', 'Fake Band', { primaryType: null, secondaryTypes: ['Soundtrack'] })]), 'a');
  assert.equal(coverOf('Made Up (Deluxe)', 'The Fakes', [mbg('a', 'Made Up by The Fakes', 'The Fakes')]), 'a');
  assert.equal(coverOf('Made Up Live Recordings', 'Fake Band', [mbg('x', 'Made Up', 'Fake Band'), mbg('a', 'Made Up: Live Recordings 2003–2009', 'Fake Band')]), 'a');
});

test('chooseCoverMatch: the extra leeway does not let the wrong record in', () => {
  assert.equal(coverOf('Made Up', 'Fake Band', [mbg('a', 'Made Up', 'Various Artists')]), 'none');
  assert.equal(coverOf('Made Up', 'Various Artists', [mbg('a', 'Made Up', 'Fake Band')]), 'none');
  assert.equal(coverOf('Made Up', 'Blur', [mbg('a', 'Made Up', 'Blue')]), 'none', 'short names must match exactly');
  assert.equal(coverOf('Made Up', 'Fake Bandits', [mbg('a', 'Made Up', 'Fake Pundits')]), 'none', 'more than one letter out');
  assert.equal(coverOf('Made Up Original Soundtrack', 'Fake Band', [mbg('a', 'Made Up', 'Fake Band')]), 'none', 'an ordinary album is not the soundtrack');
  assert.equal(coverOf('Made Up', 'Fake Band', [mbg('a', 'Made Up by Night', 'Fake Band')]), 'none');
  assert.equal(coverOf('Works (Symphony No. 3)', 'Fake Band', [mbg('a', 'Works (Symphony No. 5)', 'Fake Band')]), 'none');
  assert.equal(coverOf('Made Up, Vol. 5', 'Various Artists', [mbg('a', 'Made Up, Vol. 4', 'Various Artists')]), 'none');
});

test('coverQueries: a second question only when it would differ', () => {
  assert.deepEqual(L.coverQueries('Made Up (Deluxe Edition)', 'Fake Band'), [{ title: 'Made Up', artist: 'Fake Band' }, { title: 'Made Up', artist: '' }]);
  assert.deepEqual(L.coverQueries('Made Up', ''), [{ title: 'Made Up', artist: '' }]);
  assert.deepEqual(L.coverQueries('Salt & Sand', 'Fake One, Fake Two'), [{ title: 'Salt & Sand', artist: 'Fake One, Fake Two' }, { title: 'Salt and Sand', artist: 'Fake One' }, { title: 'Salt & Sand', artist: '' }]);
});

// ─── Get and Got ───────────────────────────────────────────────────────────────
test('markGot / moveBackToGet: a record is wanted or owned, never both, and its tab does not change', () => {
  const a = album({ vinyl: true, archived: true });
  L.markGot(a, 'CD', 5000);
  assert.deepEqual([a.vinyl, a.got, a.gotFormat, a.gotAt, a.archived, L.albumSection(a)], [false, true, 'CD', 5000, true, 'archive']);
  L.moveBackToGet(a);
  assert.deepEqual([a.vinyl, 'got' in a, 'gotFormat' in a, 'gotAt' in a, a.archived], [true, false, false, false, true]);
  L.markGot(a, 'Cassette'); // unknown format, no date
  assert.deepEqual([a.gotFormat, a.gotAt], ['Vinyl', null]);
});

test('gotAlbums: newest first, then ones owned already', () => {
  const list = [album({ title: 'want', vinyl: true }), album({ title: 'old', got: true, gotAt: null, addedAt: 9 }), album({ title: 'sep', got: true, gotAt: 100 }), album({ title: 'older', got: true, gotAt: null, addedAt: 3 }), album({ title: 'dec', got: true, gotAt: 200 })];
  assert.deepEqual(L.gotAlbums(list).map(a => a.title), ['dec', 'sep', 'old', 'older']);
});

test('gotText: format, and the month when known', () => {
  assert.equal(L.gotText({ gotFormat: 'Vinyl', gotAt: new Date(2026, 11, 22).getTime() }), 'Vinyl · Dec 2026');
  assert.equal(L.gotText({ gotFormat: 'CD', gotAt: null }), 'CD');
});

test('detachAlbum: off the Shelf and Archive, no streaming link, still owned', () => {
  const a = album({ archived: true, spotifyUrl: 'https://open.spotify.com/album/x' });
  L.markGot(a, 'Vinyl', 1);
  L.detachAlbum(a);
  assert.deepEqual([a.archived, a.detached, a.spotifyUrl, a.got, L.albumLocation(a), L.hasLeftShelf(a)], [false, true, null, true, 'Got', true]);
});

test('a backup keeps Got records, cleans odd values and counts them', () => {
  const a = L.sanitizeAlbum(album({ got: true, gotFormat: 'CD', gotAt: 7, vinyl: true }));
  assert.deepEqual([a.got, a.gotFormat, a.gotAt, a.vinyl], [true, 'CD', 7, false]);
  const b = L.sanitizeAlbum(album({ got: true, gotFormat: '<b>', gotAt: 'soon' }));
  assert.deepEqual([b.gotFormat, b.gotAt], ['Vinyl', null]);
  assert.equal('got' in L.sanitizeAlbum(album({ got: 'yes', gotAt: 7 })), false);
  assert.match(L.describeBackup({ albums: [a, album()], skipped: 0 }), /1 in Got\./);
  assert.doesNotMatch(L.describeBackup({ albums: [album()], skipped: 0 }), /in Got/);
});

// ─── Photos of owned records ──────────────────────────────────────────────────
const JPEG = 'data:image/jpeg;base64,/9j/4AAQ==';
const owned = (photo, extra) => album({ got: true, gotFormat: 'Vinyl', gotAt: 1, photo, ...extra });

test('photo id: kept on owned records only, odd values dropped, cleared when it leaves Got', () => {
  assert.equal(L.sanitizeAlbum(owned('ph-a1')).photo, 'ph-a1');
  for (const bad of ['javascript:x', '../ph-a', 'ph-<b>', 7, '']) assert.equal('photo' in L.sanitizeAlbum(owned(bad)), false, String(bad));
  assert.equal('photo' in L.sanitizeAlbum(album({ photo: 'ph-a1' })), false);
  const a = owned('ph-a1');
  L.detachAlbum(a);
  assert.equal(a.photo, 'ph-a1'); // off the Shelf or Archive, still owned
  L.moveBackToGet(a);
  assert.equal('photo' in a, false);
});

test('backup photos: only JPEG text, only for albums in the file', () => {
  const list = [owned('ph-1'), owned('ph-2'), owned('ph-3'), owned('ph-4'), album()];
  const raw = { 'ph-1': JPEG, 'ph-2': 'data:image/svg+xml;base64,PHN2Zz4=', 'ph-3': JPEG + '"><script>', 'ph-4': 'https://example.com/x.jpg', 'ph-9': JPEG };
  assert.deepEqual({ ...L.sanitizePhotos(raw, list) }, { 'ph-1': JPEG });
  for (const none of [undefined, null, 'x', []]) assert.deepEqual({ ...L.sanitizePhotos(none, list) }, {});
  assert.deepEqual({ ...L.sanitizePhotos({ 'ph-1': 'data:image/jpeg;base64,' + 'A'.repeat(3 * 1024 * 1024) }, list) }, {});
});

test('a backup with photos round-trips, and one from before photos still opens', () => {
  const file = extra => JSON.stringify({ app: 'LPQ', backupVersion: 1, albums: [owned('ph-1'), owned()], settings: {}, ...extra });
  const b = L.parseBackup(file({ photos: { 'ph-1': JPEG } }));
  assert.deepEqual([b.albums[0].photo, b.photos['ph-1']], ['ph-1', JPEG]);
  assert.match(L.describeBackup(b), /2 in Got, 1 with your own photo\./);
  const old = L.parseBackup(file());
  assert.deepEqual({ ...old.photos }, {});
  assert.match(L.describeBackup(old), /2 in Got\./);
});

test('stalePhotoIds: only unused pictures older than a day, and never when there are no albums', () => {
  const day = 86400000, now = 10 * day;
  const recs = [{ id: 'ph-used', at: 0 }, { id: 'ph-old', at: 0 }, { id: 'ph-new', at: now - 1000 }, { id: 'ph-undo', at: 0 }];
  assert.deepEqual([...L.stalePhotoIds(recs, [owned('ph-used')], [owned('ph-undo')], now)], ['ph-old']);
  assert.deepEqual([...L.stalePhotoIds(recs, [], [], now)], []);
});

test('fitWithin: whole picture, longer side capped, small ones left alone', () => {
  assert.deepEqual({ ...L.fitWithin(3000, 4000, 1400) }, { w: 1050, h: 1400 });
  assert.deepEqual({ ...L.fitWithin(4000, 3000, 1400) }, { w: 1400, h: 1050 });
  assert.deepEqual({ ...L.fitWithin(800, 800, 1400) }, { w: 800, h: 800 });
  assert.deepEqual({ ...L.fitWithin(9000, 2, 1400) }, { w: 1400, h: 1 });
});

// ─── app.js start-up ───────────────────────────────────────────────────────────
test('app.js: no helper is defined as a const below init(), which draws the lists before that line runs', () => {
  const app = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const start = app.indexOf('(function init()');
  assert.ok(start > 0);
  assert.deepEqual(app.slice(start).match(/^(const|let) \w+ = (async )?(\([^)]*\)|\w+) =>.*/gm) || [], []);
});

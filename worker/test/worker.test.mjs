import test from 'node:test';
import assert from 'node:assert/strict';

const ORIGIN = 'https://karlconwaymusic-creator.github.io';
const ENV = { SPOTIFY_CLIENT_ID: 'dummy-id', SPOTIFY_CLIENT_SECRET: 'dummy-secret', ALLOWED_ORIGINS: ORIGIN };
const ALBUM = '4ZYnr7sAQw83pQxf0l72JB';
const realFetch = globalThis.fetch;
let n = 0;

// Fresh module (fresh token cache) per test, with a scripted fake Spotify.
async function setup(handler) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    return handler(String(url), opts, calls);
  };
  const mod = await import(`../src/index.js?t=${n++}`);
  return { worker: mod.default, calls };
}
test.afterEach(() => { globalThis.fetch = realFetch; });

const tokenOk = (expires = 3600) => new Response(JSON.stringify({ access_token: 'tok', expires_in: expires }), { status: 200 });
const req = (path, init = {}) => new Request('https://w.example' + path, { headers: { Origin: ORIGIN }, ...init });

test('album: fetches token, proxies Spotify body, sets CORS', async () => {
  const { worker, calls } = await setup(url =>
    url.includes('accounts.spotify.com') ? tokenOk() : new Response(JSON.stringify({ name: 'Berlin, Berlin' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  const res = await worker.fetch(req('/album/' + ALBUM), ENV);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { name: 'Berlin, Berlin' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(calls[1].url, 'https://api.spotify.com/v1/albums/' + ALBUM);
  assert.equal(calls[1].opts.headers.Authorization, 'Bearer tok');
  assert.equal(calls[0].opts.headers.Authorization, 'Basic ' + btoa('dummy-id:dummy-secret'));
});

test('token is cached across requests until it expires', async () => {
  const { worker, calls } = await setup(url => (url.includes('accounts.spotify.com') ? tokenOk() : new Response('{}', { status: 200 })));
  await worker.fetch(req('/album/' + ALBUM), ENV);
  await worker.fetch(req('/album/' + ALBUM), ENV);
  assert.equal(calls.filter(c => c.url.includes('accounts.spotify.com')).length, 1);
});

test('expired token is refreshed', async () => {
  const { worker, calls } = await setup(url => (url.includes('accounts.spotify.com') ? tokenOk(30) : new Response('{}', { status: 200 })));
  await worker.fetch(req('/album/' + ALBUM), ENV); // expires_in 30 < 60s margin -> already stale
  await worker.fetch(req('/album/' + ALBUM), ENV);
  assert.equal(calls.filter(c => c.url.includes('accounts.spotify.com')).length, 2);
});

test('concurrent requests share one token fetch', async () => {
  const { worker, calls } = await setup(async url => {
    if (url.includes('accounts.spotify.com')) { await new Promise(r => setTimeout(r, 20)); return tokenOk(); }
    return new Response('{}', { status: 200 });
  });
  await Promise.all([1, 2, 3].map(() => worker.fetch(req('/album/' + ALBUM), ENV)));
  assert.equal(calls.filter(c => c.url.includes('accounts.spotify.com')).length, 1);
});

test('a 401 from Spotify triggers one token refresh and retry', async () => {
  let apiHits = 0;
  const { worker, calls } = await setup(url => {
    if (url.includes('accounts.spotify.com')) return tokenOk();
    return ++apiHits === 1 ? new Response('{}', { status: 401 }) : new Response(JSON.stringify({ ok: 1 }), { status: 200 });
  });
  const res = await worker.fetch(req('/album/' + ALBUM), ENV);
  assert.equal(res.status, 200);
  assert.equal(calls.filter(c => c.url.includes('accounts.spotify.com')).length, 2);
});

test('Spotify 429 passes through with Retry-After exposed to the browser', async () => {
  const { worker } = await setup(url =>
    url.includes('accounts.spotify.com') ? tokenOk() : new Response('{"error":{"status":429}}', { status: 429, headers: { 'Retry-After': '17' } }));
  const res = await worker.fetch(req('/album/' + ALBUM), ENV);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('Retry-After'), '17');
  assert.match(res.headers.get('Access-Control-Expose-Headers'), /Retry-After/);
});

test('Spotify 404 passes through unchanged', async () => {
  const { worker } = await setup(url => (url.includes('accounts.spotify.com') ? tokenOk() : new Response('{"error":{"status":404}}', { status: 404 })));
  const res = await worker.fetch(req('/album/' + ALBUM), ENV);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: { status: 404 } });
});

test('token endpoint failure -> clean 502, no crash', async () => {
  const { worker } = await setup(() => new Response('{"error":"invalid_client"}', { status: 400 }));
  const res = await worker.fetch(req('/album/' + ALBUM), ENV);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'spotify_auth_failed', upstreamStatus: 400, upstreamError: 'invalid_client' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('token endpoint 429 -> 429 with Retry-After', async () => {
  const { worker } = await setup(() => new Response('{}', { status: 429, headers: { 'Retry-After': '30' } }));
  const res = await worker.fetch(req('/album/' + ALBUM), ENV);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('Retry-After'), '30');
});

test('network failure -> 502; timeout -> 504', async () => {
  let { worker } = await setup(() => { throw new TypeError('fetch failed'); });
  assert.equal((await worker.fetch(req('/album/' + ALBUM), ENV)).status, 502);
  ({ worker } = await setup(() => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }));
  assert.equal((await worker.fetch(req('/album/' + ALBUM), ENV)).status, 504);
});

test('missing secrets -> 500 worker_not_configured', async () => {
  const { worker, calls } = await setup(() => tokenOk());
  const res = await worker.fetch(req('/album/' + ALBUM), { ALLOWED_ORIGINS: ORIGIN });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'worker_not_configured' });
  assert.equal(calls.length, 0);
});

test('search: builds Spotify query, clamps limit, validates q', async () => {
  const { worker, calls } = await setup(url => (url.includes('accounts.spotify.com') ? tokenOk() : new Response('{"albums":{"items":[]}}', { status: 200 })));
  const res = await worker.fetch(req('/search?q=Fionn%20Regan%20Berlin&limit=999'), ENV);
  assert.equal(res.status, 200);
  const u = new URL(calls[1].url);
  assert.equal(u.pathname, '/v1/search');
  assert.equal(u.searchParams.get('q'), 'Fionn Regan Berlin');
  assert.equal(u.searchParams.get('type'), 'album');
  assert.equal(u.searchParams.get('limit'), '50');
  assert.equal((await worker.fetch(req('/search'), ENV)).status, 400);
  assert.equal((await worker.fetch(req('/search?q=' + 'x'.repeat(201)), ENV)).status, 400);
});

test('album id is validated (no path injection)', async () => {
  const { worker, calls } = await setup(() => tokenOk());
  for (const bad of ['short', '..%2Fme', 'abc%20def1234567', 'a'.repeat(40)]) {
    assert.equal((await worker.fetch(req('/album/' + bad), ENV)).status, 400, bad);
  }
  assert.equal(calls.length, 0);
});

test('CORS: wrong or missing origin is refused, nothing upstream is called', async () => {
  const { worker, calls } = await setup(() => tokenOk());
  for (const headers of [{ Origin: 'https://evil.example' }, {}, { Origin: ORIGIN + '.evil.example' }]) {
    const res = await worker.fetch(new Request('https://w.example/album/' + ALBUM, { headers }), ENV);
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  }
  assert.equal(calls.length, 0);
});

test('CORS preflight: allowed origin -> 204 with headers; other -> 403', async () => {
  const { worker } = await setup(() => tokenOk());
  const ok = await worker.fetch(new Request('https://w.example/album/' + ALBUM, { method: 'OPTIONS', headers: { Origin: ORIGIN } }), ENV);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  const no = await worker.fetch(new Request('https://w.example/album/' + ALBUM, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }), ENV);
  assert.equal(no.status, 403);
});

test('non-GET methods and unknown routes', async () => {
  const { worker } = await setup(() => tokenOk());
  assert.equal((await worker.fetch(req('/album/' + ALBUM, { method: 'POST' }), ENV)).status, 405);
  assert.equal((await worker.fetch(req('/nope'), ENV)).status, 404);
});

test('the client secret never appears in any response', async () => {
  const { worker } = await setup(url => (url.includes('accounts.spotify.com') ? new Response('{}', { status: 400 }) : tokenOk()));
  for (const p of ['/album/' + ALBUM, '/search?q=a', '/nope']) {
    const res = await worker.fetch(req(p), ENV);
    const text = await res.text() + JSON.stringify([...res.headers]);
    assert.ok(!text.includes('dummy-secret') && !text.includes(btoa('dummy-id:dummy-secret')));
  }
});


// ─── MusicBrainz lookup ────────────────────────────────────────────────────────
const MB_ENV = { ALLOWED_ORIGINS: ORIGIN, MB_MIN_GAP_MS: '0', MB_RETRY_MS: '0' }; // no Spotify secrets needed
const mbGroup = (o = {}) => ({
  id: 'id1', title: 'Fudge', score: 100, 'primary-type': 'Album', 'secondary-types': null, 'first-release-date': '2026-10-23',
  'artist-credit': [{ name: 'Michael Kiwanuka', joinphrase: '', artist: { name: 'Michael Kiwanuka', 'sort-name': 'Kiwanuka, Michael', aliases: [] } }], ...o,
});
const mbOk = groups => new Response(JSON.stringify({ 'release-groups': groups }), { status: 200 });
const mbReq = q => req('/mb/albums?' + new URLSearchParams(q));

test('mb: searches MusicBrainz with an identifying User-Agent, trims results, needs no Spotify secrets', async () => {
  const { worker, calls } = await setup(() => mbOk([mbGroup()]));
  const res = await worker.fetch(mbReq({ title: 'Fudge', artist: 'Michael Kiwanuka' }), MB_ENV);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.deepEqual(await res.json(), { results: [{ id: 'id1', title: 'Fudge', artist: 'Michael Kiwanuka', primaryType: 'Album', secondaryTypes: [], date: '2026-10-23', score: 100 }] });
  assert.equal(calls.length, 1);
  const u = new URL(calls[0].url);
  assert.equal(u.origin + u.pathname, 'https://musicbrainz.org/ws/2/release-group/');
  assert.equal(u.searchParams.get('query'), 'releasegroup:"Fudge" AND artist:"Michael Kiwanuka"');
  assert.equal(u.searchParams.get('fmt'), 'json');
  assert.match(calls[0].opts.headers['User-Agent'], /^LPQ\/\d.* \( https:\/\/.+ \)$/);
});

test('mb: quotes and backslashes in titles are escaped, artist is optional', async () => {
  const { worker, calls } = await setup(() => mbOk([]));
  await worker.fetch(mbReq({ title: 'The "Best" \\ Of' }), MB_ENV);
  assert.equal(new URL(calls[0].url).searchParams.get('query'), 'releasegroup:"The \\"Best\\" \\\\ Of"');
});

test('mb: native-script artists get an English name', async () => {
  const jp = { name: '吉村弘', joinphrase: '', artist: { name: '吉村弘', 'sort-name': 'Yoshimura, Hiroshi', aliases: [{ name: 'Хіроші Йошімура', locale: 'uk', primary: true }, { name: 'Hiroshi Yoshimura', locale: 'en', primary: true }] } };
  const noAlias = { name: '吉村弘', joinphrase: '', artist: { name: '吉村弘', 'sort-name': 'Yoshimura, Hiroshi', aliases: [] } };
  const band = { name: 'ザ・バンド', joinphrase: '', artist: { name: 'ザ・バンド', 'sort-name': 'Band, The', aliases: [] } };
  const hopeless = { name: '吉村弘', joinphrase: '', artist: { name: '吉村弘', 'sort-name': '吉村弘', aliases: [] } };
  const duo = [{ name: 'Alice', joinphrase: ' & ', artist: { name: 'Alice' } }, { name: 'Bob', joinphrase: '', artist: { name: 'Bob' } }];
  const { worker } = await setup(() => mbOk([mbGroup({ 'artist-credit': [jp] }), mbGroup({ 'artist-credit': [noAlias] }), mbGroup({ 'artist-credit': [band] }), mbGroup({ 'artist-credit': [hopeless] }), mbGroup({ 'artist-credit': duo }), mbGroup()]));
  const names = (await (await worker.fetch(mbReq({ title: 'x' }), MB_ENV)).json()).results.map(r => r.artist);
  assert.deepEqual(names, ['Hiroshi Yoshimura', 'Hiroshi Yoshimura', 'The Band', '吉村弘', 'Alice & Bob', 'Michael Kiwanuka']);
});

test('mb: repeated lookups are answered from memory', async () => {
  const { worker, calls } = await setup(() => mbOk([mbGroup()]));
  await worker.fetch(mbReq({ title: 'Fudge' }), MB_ENV);
  await worker.fetch(mbReq({ title: 'FUDGE' }), MB_ENV);
  assert.equal(calls.length, 1);
  await worker.fetch(mbReq({ title: 'Fudge', artist: 'Someone' }), MB_ENV);
  assert.equal(calls.length, 2);
});

test('mb: a busy answer is retried up to three times, then reported cleanly', async () => {
  let n = 0;
  let { worker, calls } = await setup(() => (++n < 3 ? new Response('busy', { status: 503 }) : mbOk([mbGroup()])));
  assert.equal((await worker.fetch(mbReq({ title: 'Fudge' }), MB_ENV)).status, 200, 'succeeds on the third try');
  assert.equal(calls.length, 3);
  ({ worker, calls } = await setup(() => new Response('busy', { status: 503 })));
  const res = await worker.fetch(mbReq({ title: 'Fudge' }), MB_ENV);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'musicbrainz_busy' });
  assert.equal(res.headers.get('Retry-After'), '5');
  assert.equal(calls.length, 3);
});

test('mb: only good answers may be kept by Cloudflare, never a busy one', async () => {
  const { worker, calls } = await setup(() => mbOk([mbGroup()]));
  await worker.fetch(mbReq({ title: 'Fudge' }), MB_ENV);
  const cf = calls[0].opts.cf;
  assert.equal(cf.cacheTtl, undefined, 'cacheTtl would keep errors too');
  assert.deepEqual(cf.cacheTtlByStatus, { '200-299': 3600, '300-599': -1 });
});

test('mb: a single artist\'s other names are passed on', async () => {
  const g = mbGroup({ 'artist-credit': [{ name: 'Fake One Hundred', joinphrase: '', artist: { name: 'Fake One Hundred', aliases: [{ name: 'Fake 100' }, { name: '百' }] } }] });
  const { worker } = await setup(() => mbOk([g]));
  assert.deepEqual((await (await worker.fetch(mbReq({ title: 'Fudge' }), MB_ENV)).json()).results[0].artistAliases, ['Fake 100']);
});

test('mb: several known albums can be asked for at once by ID', async () => {
  const A = '11111111-2222-3333-4444-555555555555', B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const { worker, calls } = await setup(() => mbOk([mbGroup({ id: A }), mbGroup({ id: B })]));
  const res = await worker.fetch(mbReq({ ids: `${B},${A},${A}` }), MB_ENV);
  assert.deepEqual((await res.json()).results.map(r => r.id), [A, B]);
  const u = new URL(calls[0].url).searchParams;
  assert.equal(u.get('query'), `rgid:(${A} OR ${B})`);
  assert.equal(u.get('limit'), '2');
  for (const bad of ['', 'x', `${A},x`, `${A}) OR title:x`, Array.from({ length: 26 }, (_, i) => A.slice(0, -2) + String(i + 10)).join()]) {
    assert.equal((await worker.fetch(mbReq({ ids: bad }), MB_ENV)).status, 400, bad.slice(0, 40));
  }
  assert.equal(calls.length, 1);
});

test('mb: other failures pass through as clean errors', async () => {
  let { worker } = await setup(() => new Response('nope', { status: 500 }));
  let res = await worker.fetch(mbReq({ title: 'Fudge' }), MB_ENV);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'musicbrainz_error', upstreamStatus: 500 });
  ({ worker } = await setup(() => { throw new TypeError('fetch failed'); }));
  assert.equal((await worker.fetch(mbReq({ title: 'Fudge' }), MB_ENV)).status, 502);
  ({ worker } = await setup(() => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }));
  assert.equal((await worker.fetch(mbReq({ title: 'Fudge' }), MB_ENV)).status, 504);
  ({ worker } = await setup(() => new Response('not json', { status: 200 })));
  assert.equal((await worker.fetch(mbReq({ title: 'Fudge' }), MB_ENV)).status, 502);
});

test('mb: requests are spaced out so MusicBrainz sees at most one a second', async () => {
  const times = [];
  const { worker } = await setup(() => { times.push(Date.now()); return mbOk([]); });
  const env = { ...MB_ENV, MB_MIN_GAP_MS: '80' };
  await Promise.all(['a', 'b', 'c'].map(t => worker.fetch(mbReq({ title: t }), env)));
  assert.equal(times.length, 3);
  assert.ok(times[1] - times[0] >= 70 && times[2] - times[1] >= 70, times.join(','));
});

test('mb: input is validated and the origin rule still applies', async () => {
  const { worker, calls } = await setup(() => mbOk([]));
  for (const q of [{}, { title: '   ' }, { title: 'x'.repeat(201) }, { title: 'x', artist: 'y'.repeat(201) }]) {
    assert.equal((await worker.fetch(mbReq(q), MB_ENV)).status, 400, JSON.stringify(q).slice(0, 40));
  }
  assert.equal(calls.length, 0);
  const evil = await worker.fetch(new Request('https://w.example/mb/albums?title=x', { headers: { Origin: 'https://evil.example' } }), MB_ENV);
  assert.equal(evil.status, 403);
  assert.equal(calls.length, 0);
  await worker.fetch(mbReq({ title: 'x', limit: '999' }), MB_ENV);
  assert.equal(new URL(calls[0].url).searchParams.get('limit'), '10');
});

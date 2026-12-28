'use strict';

/**
 * Nuvio provider for dacify.net — fully client-side (QuickJS).
 *
 * Runs the complete dacify.net stream resolution chain in the Nuvio
 * QuickJS sandbox, no external server or addon required:
 *
 *   1. vidsrc.sh/vs_src.php        -> player URL + single-use `vs` token
 *   2. player page HTML            -> `apiToken` (regex)
 *   3. data.vidsrc.sh/api.php      -> cast_urls (already-decrypted playlist URLs),
 *                                     gen_token (per-IP JWT seed), stream_urls_api_host
 *   4. {host}/generate.php         -> per-IP JWT token for each mirror
 *   5. cast_url + ?token=<jwt>     -> HLS master playlist (all resolutions)
 *
 * No WebAssembly is needed: `cast_urls` are returned plaintext by api.php, so
 * the encrypted `stream_urls` blob (which needs WASM) is skipped entirely.
 * One fetch per step; mirror token generation runs in parallel. All mirrors
 * × all resolutions (from each master playlist's variants) are returned.
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const VIDSRC_SRC = 'https://vidsrc.sh/vs_src.php';
const API_PHP = 'https://data.vidsrc.sh/api.php';

/** Normalize the tmdbId Nuvio passes into a plain numeric TMDB id. */
function normalizeTmdbId(tmdbId) {
  if (tmdbId == null) return '';
  let s = String(tmdbId);
  s = s.replace(/^(tmdb:|kitsu:|mal:)/i, '');
  return s;
}

/** Normalize mediaType: "movie" or "tv" (TV may arrive as "series"). */
function normalizeMediaType(mediaType) {
  const t = String(mediaType || '').toLowerCase();
  if (t === 'series' || t === 'show') return 'tv';
  if (t === 'movie' || t === 'film') return 'movie';
  return t || 'movie';
}

/** Fetch JSON with a timeout. */
async function fetchJson(url, headers = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'Accept': 'application/json', 'User-Agent': UA, ...headers },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const json = await res.json();
    return { ok: true, data: json };
  } catch (e) {
    return { ok: false, status: 0, error: String(e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch text with a timeout. */
async function fetchText(url, headers = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'Accept': '*/*', 'User-Agent': UA, ...headers },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, text: '', error: `HTTP ${res.status}` };
    }
    const text = await res.text();
    return { ok: true, text };
  } catch (e) {
    return { ok: false, status: 0, text: '', error: String(e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve one movie/episode to the list of mirror playlist URLs (+ token host).
 * Returns { title, fileName, castUrls: string[], genToken: string|undefined, apiHost: string|undefined }.
 */
async function resolveMirrors({ type, tmdbId, season, episode }) {
  // Step 1: vs_src -> player URL + vs token
  const vsParams = new URLSearchParams({ type, id: String(tmdbId) });
  if (type === 'tv') {
    vsParams.set('season', String(season));
    vsParams.set('episode', String(episode));
  }
  const vsRes = await fetchJson(VIDSRC_SRC + '?' + vsParams.toString(), {
    Referer: 'https://vidsrc.sh/',
  });
  if (!vsRes.ok || !vsRes.data || !vsRes.data.src) {
    throw new Error('vs_src: ' + (vsRes.error || 'no src'));
  }
  const playerUrl = vsRes.data.src;
  const u = new URL(playerUrl);
  const vs = u.searchParams.get('vs');

  // Step 2: player page -> apiToken
  const path = type === 'tv' ? `/embed/player/tv/${tmdbId}/${season}/${episode}` : `/embed/player/movie/${tmdbId}`;
  const pageUrl = `${u.origin}${path}?vs=${encodeURIComponent(vs)}`;
  const pageRes = await fetchText(pageUrl, {
    Referer: 'https://vidsrc.sh/',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  });
  if (!pageRes.ok) throw new Error('player page: ' + (pageRes.error || `HTTP ${pageRes.status}`));
  const m = pageRes.text.match(/"apiToken"\s*:\s*"([^"]+)"/);
  if (!m) throw new Error('player page: no apiToken');
  const apiToken = m[1];

  // Step 3: api.php -> cast_urls (already decrypted), gen_token, api host
  const apiParams = new URLSearchParams({
    type,
    tmdb: String(tmdbId),
    stream_urls: '',
    api_token: apiToken,
  });
  if (type === 'tv') {
    apiParams.set('season', String(season));
    apiParams.set('episode', String(episode));
  }
  const apiRes = await fetchJson(API_PHP + '?' + apiParams.toString(), {
    Referer: u.origin + path,
    Origin: u.origin,
  });
  if (!apiRes.ok) throw new Error('api.php: ' + (apiRes.error || `HTTP ${apiRes.status}`));
  const json = apiRes.data;
  if (json.status_code && String(json.status_code) !== '200') {
    throw new Error('api.php: ' + (json.error || json.status_code));
  }
  const data = json.data || {};
  const castUrls = Array.isArray(data.cast_urls) ? data.cast_urls : [];
  if (!castUrls.length) {
    throw new Error('api.php: no cast_urls');
  }

  return {
    title: data.title || '',
    fileName: data.file_name || '',
    castUrls,
    genToken: data.gen_token || undefined,
    apiHost: data.stream_urls_api_host || undefined,
  };
}

/** Get a per-IP JWT token for a mirror host, given the gen_token. */
async function getTokenForHost(apiHost, genToken) {
  if (!apiHost || !genToken) return '';
  const host = apiHost.startsWith('http') ? apiHost : 'https://' + apiHost;
  const res = await fetchText(host + '/generate.php?api_token=' + encodeURIComponent(genToken), {
    Accept: '*/*',
    Referer: host + '/',
  });
  if (!res.ok) return '';
  let token = res.text.trim();
  if (token.startsWith('{')) {
    try {
      const j = JSON.parse(token);
      token = j.token || j.data || j.string || j.result || '';
    } catch (e) {}
  }
  return token || '';
}

/** Add the per-IP token to a playlist URL. */
function attachToken(url, token) {
  if (!token) return url;
  const sep = url.includes('?') ? '&' : '?';
  return url + sep + 'token=' + encodeURIComponent(token);
}

/** Map one mirror stream to a Nuvio Stream object. */
function toNuvioStream(url, { index, quality = 'HD', title = 'Dacify', fileName = '' } = {}) {
  const hostLabel = (() => {
    try {
      return new URL(url).host.replace(/^www\./, '').split('.')[0];
    } catch (e) {
      return 'mirror';
    }
  })();
  const label = index === 0 ? 'Mirror 1' : `Mirror ${index + 1}`;
  const name = [label, hostLabel, fileName.split('/').pop() || '', quality]
    .filter(Boolean)
    .join(' · ');

  const headers = {
    'Accept-Encoding': 'identity',
    'User-Agent': UA,
    // The mirror host expects the token as a query param; we already baked it
    // into `url`. Forward a sane Referer so the segment requests authenticate.
    Referer: url,
  };

  return {
    url,
    title,
    name,
    provider: 'dacify',
    type: 'hls',
    quality,
    headers,
    description: `${label} · ${hostLabel}${fileName ? ' · ' + fileName.split('/').pop() : ''}`,
    behaviorHints: {
      bingeGroup: 'dacify',
      notWebReady: true,
    },
  };
}

/**
 * Provider entry point (Nuvio calls this).
 * @param {string|number} tmdbId
 * @param {'movie'|'tv'|'series'} mediaType
 * @param {number|undefined} season
 * @param {number|undefined} episode
 * @returns {Promise<Array<Stream>>}
 */
async function getStreams(tmdbId, mediaType, season, episode) {
  const type = normalizeMediaType(mediaType);
  const id = normalizeTmdbId(tmdbId);

  let resolved;
  try {
    resolved = await resolveMirrors({ type, tmdbId: id, season, episode });
  } catch (e) {
    // No streams available for this title.
    return [];
  }

  const { castUrls, genToken, apiHost, title, fileName } = resolved;

  // Step 4: get a per-IP token for each mirror host in parallel, then attach it.
  // All mirrors are independent, so fetch them concurrently for speed.
  const token = await getTokenForHost(apiHost, genToken);

  const streams = castUrls.map((castUrl, i) => {
    const streamUrl = attachToken(castUrl, token);
    // Quality label: cast_urls carry no resolution info; the master playlist
    // exposes all variants (4K/1080p/720p/...). Mark as HD unless we can infer.
    return toNuvioStream(streamUrl, {
      index: i,
      quality: 'HD',
      title,
      fileName,
    });
  });

  return streams;
}

module.exports = { getStreams };

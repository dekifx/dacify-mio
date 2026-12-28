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
    // api.php often returns gen_token=false; the site's own client falls back to
  // the apiToken for /generate.php. Don't drop the token in that case.
  genToken: data.gen_token || apiToken,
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

/**
 * Add (or replace) the per-IP token on a playlist URL.
 * The token must be on the variant playlists too: the player fetches each media
 * playlist separately and does not inherit the master's query string, so a
 * clean variant URL would get a 403.
 */
function attachToken(url, token) {
  if (!token) return url;
  try {
    const u = new URL(url);
    u.searchParams.set('token', token);
    return u.href;
  } catch (e) {
    const sep = url.includes('?') ? '&' : '?';
    return url + sep + 'token=' + encodeURIComponent(token);
  }
}

/**
 * Parse an HLS master playlist into its variants.
 * Returns [{ url, bandwidth, resolution, label }] where url is the absolute
 * media-playlist URL for that variant (resolved against the master URL).
 */
function parseMaster(text, masterUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  let pending = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('#EXT-X-STREAM-INF')) {
      pending = t;
      continue;
    }
    if (t.startsWith('#') || !pending) continue;
    // This line is the media-playlist URI for the pending variant.
    const m = /RESOLUTION=(\d{2,4})x(\d{2,4})/.exec(pending);
    const bw = /BANDWIDTH=(\d+)/.exec(pending);
    const w = m ? Number(m[1]) : 0;
    const h = m ? Number(m[2]) : 0;
    const abs = new URL(t, masterUrl).href;
    variants.push({
      url: abs,
      bandwidth: bw ? Number(bw[1]) : 0,
      width: w,
      height: h,
      // Label from the larger dimension; 640x266 -> ~360p style.
      label: w && h ? `${w}x${h}` : 'HD',
    });
    pending = null;
  }
  return variants;
}

/** Label a master playlist variant's resolution into a friendly quality string. */
function qualityLabel(width, height) {
  const h = height || 0;
  if (h >= 2160) return '2160p';
  if (h >= 1440) return '1440p';
  if (h >= 1080) return '1080p';
  if (h >= 720) return '720p';
  if (h >= 480) return '480p';
  if (h >= 360) return '360p';
  if (h > 0) return `${h}p`;
  return 'HD';
}

/**
 * Fetch a mirror's master playlist and return its variants.
 * Returns { variants: [...], masterUrl } or null if it can't be fetched/parsed.
 * Set DACIFY_PROXY_URL to route the master fetch through a local proxy (used
 * by tests/CI where the upstream host is Cloudflare-blocked from the runner).
 */
// Test-only seam (see .probe-tmp/testproxy.cjs): when DACIFY_PROXY_URL is
// set, master fetches go through a local proxy so the chain can be exercised
// from a host Cloudflare blocks. It reads process.env, which does not exist
// in Nuvio's QuickJS sandbox, so it is a permanent no-op there.
const MASTER_PROXY =
  (typeof process !== 'undefined' && process.env && process.env.DACIFY_PROXY_URL) || '';

async function probeMaster(castUrl, token) {
  let url = attachToken(castUrl, token);
  if (MASTER_PROXY) url = MASTER_PROXY + '/?u=' + encodeURIComponent(url);
  const res = await fetchText(url, { Referer: url, Accept: 'application/vnd.apple.mpegurl' });
  if (!res.ok || !res.text || !res.text.includes('#EXTM3U')) return null;
  // Token on every variant: the player fetches media playlists separately and
  // does not inherit the master's query string.
  const variants = parseMaster(res.text, url).map((v) => ({
    ...v,
    url: attachToken(v.url, token),
  }));
  if (!variants.length) return null;
  return { variants, masterUrl: url };
}

/** Map one mirror stream to a Nuvio Stream object. */
function toNuvioStream(url, { index, quality = 'HD', title = 'Dacify', fileName = '', mirrorLabel, variantLabel } = {}) {
  const hostLabel = (() => {
    try {
      return new URL(url).host.replace(/^www\./, '').split('.')[0];
    } catch (e) {
      return 'mirror';
    }
  })();
  const mirror = mirrorLabel || (index === 0 ? 'Mirror 1' : `Mirror ${index + 1}`);
  // Display name: "Mirror 1 · littlecometlab · 1080p · 1920x800"
  const name = [mirror, hostLabel, variantLabel, quality]
    .filter(Boolean)
    .join(' · ');

  const headers = {
    'Accept-Encoding': 'identity',
    'User-Agent': UA,
    // Mirror host expects the token as a query param (already baked into `url`).
    // Send the mirror's own origin as Referer/Origin; some hosts 403 otherwise.
    Referer: (() => { try { return new URL(url).origin + '/'; } catch (e) { return url; } })(),
    Origin: (() => { try { return new URL(url).origin; } catch (e) { return ''; } })(),
  };

  return {
    url,
    title,
    name,
    provider: 'dacify',
    type: 'hls',
    quality,
    headers,
    description: `${mirror} · ${hostLabel}${variantLabel ? ' · ' + variantLabel : ''}`,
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

  // Step 4: get a per-IP token for the mirror host(s) in parallel. Usually all
  // mirrors share one host (and thus one token); if they differ, we generate
  // one per host. Mirrors are independent, so fetch them concurrently.
  const hosts = Array.from(new Set(castUrls.map((u) => {
    try { return new URL(u).origin; } catch (e) { return ''; }
  }).filter(Boolean)));
  const tokens = await Promise.all(
    hosts.map((h) =>
      h === apiHost ? getTokenForHost(apiHost, genToken) : getTokenForHost(h, genToken),
    ),
  );
  const tokenForHost = new Map(hosts.map((h, i) => [h, tokens[i]]));
  const token = tokenForHost.get(apiHost) || tokens[0] || '';

  // Step 5: probe each mirror's master playlist, then expand to one stream per
  // resolution variant. Mirrors are independent — probe them in parallel so a
  // slow one doesn't hold up the others.
  const probed = await Promise.all(
    castUrls.map(async (castUrl, i) => {
      const host = (() => { try { return new URL(castUrl).origin; } catch (e) { return ''; } })();
      const tk = tokenForHost.get(host) || token;
      try {
        const r = await probeMaster(castUrl, tk);
        return r ? { castUrl, variants: r.variants, masterUrl: r.masterUrl } : null;
      } catch (e) {
        return null;
      }
    }),
  );

  const streams = [];
  for (let i = 0; i < castUrls.length; i++) {
    const p = probed[i];
    if (p && p.variants.length) {
      // One Nuvio stream per resolution variant of this mirror.
      p.variants.forEach((v, vi) => {
        streams.push(toNuvioStream(v.url, {
          index: i * 100 + vi, // stable distinct index per variant
          quality: qualityLabel(v.width, v.height),
          title,
          fileName,
          mirrorLabel: mirrorLabelFor(i),
          variantLabel: `${qualityLabel(v.width, v.height)} · ${v.label}`,
        }));
      });
    } else {
      // Fallback: master couldn't be fetched/probed. Return the master URL
      // (player will pick the top variant) under a generic label.
      streams.push(toNuvioStream(p ? p.masterUrl : attachToken(castUrls[i], token), {
        index: i,
        quality: 'HD',
        title,
        fileName,
        mirrorLabel: mirrorLabelFor(i),
        variantLabel: 'HD',
      }));
    }
  }

  return streams;
}

/** Human mirror label for mirror index i. */
function mirrorLabelFor(i) {
  return i === 0 ? 'Mirror 1' : `Mirror ${i + 1}`;
}

module.exports = { getStreams };

'use strict';

/**
 * Nuvio provider for dacify.net.
 *
 * Thin QuickJS wrapper over the running stremio-dacify-addon (Node.js).
 * The addon performs the full resolution chain (vidsrc.sh → player page →
 * api.php → per-IP token → HLS proxy with JPEG-prefix stripping) and returns
 * every mirror as its own stream, so one fetch gives all mirrors × all
 * resolutions — fast, same as opening the stream on the site itself.
 *
 * QuickJS has no WebAssembly (needed to decrypt encrypted stream_urls) and
 * Nuvio's player does not strip the JPEG prefix the site wraps around its
 * .jpg TS segments, so the resolution must run in the Node addon, not here.
 *
 * Endpoint used:
 *   GET {addonBase}/tmdb/stream/movie/<tmdbId>.json
 *   GET {addonBase}/tmdb/stream/series/<tmdbId>:<season>:<episode>.json
 *
 * Response: { streams: [{ url, name, description, subtitles[], behaviorHints }] }
 */

const DEFAULT_ADDON_BASE = 'http://192.168.1.172:7000';

/** Read scraper config from manifest (Nuvio injects `config` at module scope if present). */
const manifestConfig = typeof config !== 'undefined' ? config : {};
const addonBase =
  (manifestConfig.addonBase && String(manifestConfig.addonBase).replace(/\/+$/, '')) ||
  DEFAULT_ADDON_BASE;

/** Normalize the tmdbId Nuvio passes into a plain numeric TMDB id. */
function normalizeTmdbId(tmdbId) {
  if (tmdbId == null) return '';
  let s = String(tmdbId);
  // strip known prefixes
  s = s.replace(/^(tmdb:|kitsu:|mal:)/i, '');
  // IMDB ttXXXXXXX — try to keep numeric if it already is, otherwise pass through
  // (the addon needs a TMDB id; callers should pass tmdb: ids where possible).
  if (s.startsWith('tt')) return s;
  return s;
}

/** Normalize mediaType: Nuvio sends "movie" or "tv" (TV may arrive as "series"). */
function normalizeMediaType(mediaType) {
  const t = String(mediaType || '').toLowerCase();
  if (t === 'series' || t === 'show') return 'tv';
  if (t === 'movie' || t === 'film') return 'movie';
  return t || 'movie';
}

/** Fetch JSON with a short timeout so a slow/hung addon doesn't stall Nuvio. */
async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'Accept': 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, streams: [], error: `HTTP ${res.status}` };
    }
    const json = await res.json();
    return { ok: true, streams: json.streams || [], error: json.error || null };
  } catch (e) {
    return { ok: false, status: 0, streams: [], error: String(e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timer);
  }
}

/** Map one addon stream to a Nuvio Stream object. */
function toNuvioStream(s, index) {
  const quality = s.description
    ? String(s.description).split('\n').find((part) => /\d{3,4}p/i.test(part)) ||
      String(s.description).split('\n')[0] ||
      ''
    : '';
  const q = /\d{3,4}p/.exec(quality || '') ? RegExp.$1 + 'p' : 'HD';

  // The addon's URL already goes through its HLS proxy, which re-serves the
  // master playlist with addon-relative variant/segment URLs and strips the
  // JPEG prefix of every ".jpg" TS segment. Nuvio fetches it directly.
  const headers = {
    'Accept-Encoding': 'identity',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  };

  const stream = {
    // `url` is the only required field.
    url: s.url,
    // Display: Nuvio shows `title` if present, else `name`.
    title: s.name || 'Dacify',
    name: 'Dacify',
    provider: 'dacify',
    type: 'hls',
    quality: q || 'HD',
    headers,
    // Keep the mirror label/filename for info.
    description: s.description || undefined,
  };

  if (Array.isArray(s.subtitles)) {
    stream.subtitles = s.subtitles.map((sub) => ({
      url: sub.url,
      language: sub.language || 'en',
      name: sub.name || sub.language || 'Subtitle',
      headers: sub.headers || headers,
    }));
  }

  // All mirrors of the same title share a binge group so Nuvio can group them.
  stream.behaviorHints = s.behaviorHints || { bingeGroup: 'dacify', notWebReady: true };

  return stream;
}

/**
 * Provider entry point.
 * @param {string|number} tmdbId
 * @param {'movie'|'tv'|'series'} mediaType
 * @param {number|undefined} season
 * @param {number|undefined} episode
 * @returns {Promise<Array<Stream>>}
 */
async function getStreams(tmdbId, mediaType, season, episode) {
  const type = normalizeMediaType(mediaType);
  const id = normalizeTmdbId(tmdbId);

  let url;
  if (type === 'tv' && season != null && episode != null) {
    url = `${addonBase}/tmdb/stream/series/${id}:${season}:${episode}.json`;
  } else if (type === 'tv') {
    // TV without season/episode: still call series endpoint (season/episode 0) to
    // get any available streams; the addon will resolve what it can.
    url = `${addonBase}/tmdb/stream/series/${id}:0:0.json`;
  } else {
    url = `${addonBase}/tmdb/stream/movie/${id}.json`;
  }

  const result = await fetchJson(url);
  if (!result.ok || !result.streams || result.streams.length === 0) {
    return [];
  }

  return result.streams.map((s, i) => toNuvioStream(s, i));
}

module.exports = { getStreams };

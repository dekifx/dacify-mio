# dacify-nuvio

Nuvio local scraper for **dacify.net** — resolves every mirror and every resolution
client-side inside Nuvio's QuickJS sandbox.

## Install

1. Open **Nuvio**
2. Go to **Settings → Local Scrapers**
3. Add this repository URL:

```
https://raw.githubusercontent.com/Deki/dacify-nuvio/refs/heads/main/manifest.json
```

4. Enable the **Dacify** scraper

## How it works

1. `vidsrc.sh/vs_src.php` → player embed URL for the TMDB id
2. Player page → `apiToken`
3. `data.vidsrc.sh/api.php` → plaintext `cast_urls` (one per mirror, no WASM)
4. `generate.php` → per-IP JWT (short-lived, bound to your device IP)
5. Each master playlist is probed and every `#EXT-X-STREAM-INF` variant becomes
   its own Nuvio stream (one stream per mirror × resolution)

If a master cannot be probed (e.g. Cloudflare block), the scraper falls back to a
single HD stream at the master URL so playback is never lost.

## Files

- `manifest.json` — Nuvio repository manifest
- `providers/dacify.js` — the scraper (`getStreams`)

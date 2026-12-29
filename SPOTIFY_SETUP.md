# Spotify search setup

This optional Cloudflare Worker powers track metadata search. It does not provide full audio streams. Audius playback and official external search links remain available.

1. Create a Spotify developer application and obtain a client ID and secret.
2. Create a Cloudflare Worker using `spotify-worker.js`.
3. Configure ALLOWED_ORIGIN to your exact GitHub Pages origin, without a trailing slash (e.g. https://vibe-music-online.github.io).
4. Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET as Worker secrets. Never commit them.
5. Deploy the Worker and set the spotifyProxy constant in index.html to its HTTPS URL.
6. Test from the published site; API access and quotas depend on Spotify's current developer policies.

SoundCloud remains link-based until authorized search access is available.
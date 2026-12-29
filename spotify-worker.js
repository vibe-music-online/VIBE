// Cloudflare Worker: configure ALLOWED_ORIGIN, SPOTIFY_CLIENT_ID and secret SPOTIFY_CLIENT_SECRET.
let cachedToken = null;
const headers = origin => ({'Access-Control-Allow-Origin':origin,'Vary':'Origin','Content-Type':'application/json','Cache-Control':'no-store'});
const reply = (origin, status, data) => new Response(JSON.stringify(data), {status,headers:headers(origin)});
export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    if (!env.ALLOWED_ORIGIN || origin !== env.ALLOWED_ORIGIN) return new Response('Forbidden',{status:403});
    if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:{...headers(origin),'Access-Control-Allow-Methods':'GET, OPTIONS'}});
    if (request.method !== 'GET') return reply(origin,405,{error:'Method not allowed'});
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') || '').trim();
    if (url.pathname !== '/search' || !q || q.length > 160) return reply(origin,400,{error:'Invalid query'});
    if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) return reply(origin,503,{error:'Not configured'});
    try {
      if (!cachedToken || cachedToken.expiry < Date.now()) {
        const credentials = btoa(env.SPOTIFY_CLIENT_ID + ':' + env.SPOTIFY_CLIENT_SECRET);
        const tokenResponse = await fetch('https://accounts.spotify.com/api/token',{method:'POST',headers:{Authorization:'Basic '+credentials,'Content-Type':'application/x-www-form-urlencoded'},body:'grant_type=client_credentials'});
        if (!tokenResponse.ok) throw new Error('Token unavailable');
        const token = await tokenResponse.json();
        cachedToken = {value:token.access_token,expiry:Date.now()+(token.expires_in-60)*1000};
      }
      const endpoint = new URL('https://api.spotify.com/v1/search');
      endpoint.search = new URLSearchParams({q,type:'track',limit:'12'});
      const result = await fetch(endpoint,{headers:{Authorization:'Bearer '+cachedToken.value}});
      if (!result.ok) throw new Error('Search unavailable');
      const data = await result.json();
      const tracks = (data.tracks?.items || []).map(t=>({name:t.name,artist:t.artists.map(a=>a.name).join(', '),url:t.external_urls.spotify,image:t.album.images.at(-1)?.url || null}));
      return reply(origin,200,{tracks});
    } catch { cachedToken = null; return reply(origin,502,{error:'Spotify unavailable'}); }
  }
};

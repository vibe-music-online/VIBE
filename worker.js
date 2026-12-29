// VIBE Music — Spotify catalog search (metadata only, not audio).
let tokenCache = null;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
function json(data, status=200) { return Response.json(data, {status, headers: {...cors, "Cache-Control":"no-store"}}); }
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null,{status:204,headers:cors});
    if (request.method !== "GET") return json({error:"Method not allowed"},405);
    if (url.pathname === "/") return json({service:"VIBE Music API",spotify:!!(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET)});
    if (url.pathname !== "/search") return json({error:"Not found"},404);
    const q=(url.searchParams.get("q")||"").trim().slice(0,200);
    if (!q) return json({tracks:[]});
    if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) return json({error:"Spotify credentials not configured"},503);
    try {
      if (!tokenCache || tokenCache.expires < Date.now()) {
        const response=await fetch("https://accounts.spotify.com/api/token",{
          method:"POST", headers:{
            Authorization:"Basic "+btoa(env.SPOTIFY_CLIENT_ID+":"+env.SPOTIFY_CLIENT_SECRET),
            "Content-Type":"application/x-www-form-urlencoded"
          },
          body:"grant_type=client_credentials"
        });
        if (!response.ok) return json({error:"Spotify authentication failed"},502);
        const data=await response.json();
        tokenCache={value:data.access_token,expires:Date.now()+Math.max(0,data.expires_in-60)*1000};
      }
      const endpoint=new URL("https://api.spotify.com/v1/search");
      endpoint.search=new URLSearchParams({q,type:"track",limit:"10",market:"US"});
      const response=await fetch(endpoint,{headers:{Authorization:"Bearer "+tokenCache.value}});
      if (!response.ok) return json({error:"Spotify search failed"},502);
      const data=await response.json();
      return json({tracks:(data.tracks?.items||[]).filter(t=>t.external_urls?.spotify).map(t=>({name:t.name,artist:t.artists.map(a=>a.name).join(", "),url:t.external_urls.spotify}))});
    } catch { return json({error:"Spotify unavailable"},502); }
  }
};

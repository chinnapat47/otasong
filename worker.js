// Cloudflare Worker: playlist/album URL -> tracks with Deezer 30s previews, plus audio CORS proxy.
// Secrets (only needed for Spotify links): wrangler secret put SPOTIFY_ID / SPOTIFY_SECRET
const CORS = { 'access-control-allow-origin': '*' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'content-type': 'application/json' } });
const get = async (u, h) => (await fetch(u, { headers: h })).json();

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    try {
      if (u.pathname === '/api/tracks') return json(await tracks(u.searchParams.get('url') || '', env));
      if (u.pathname === '/api/audio') {
        const t = u.searchParams.get('u') || '';
        if (!/^https:\/\/[\w.-]+\.dzcdn\.net\//.test(t)) return new Response('bad url', { status: 400, headers: CORS });
        const r = await fetch(t);
        return new Response(r.body, { headers: { ...CORS, 'content-type': 'audio/mpeg', 'cache-control': 'public, max-age=3600' } });
      }
      return new Response('not found', { status: 404, headers: CORS });
    } catch (e) { return json({ error: String(e.message || e) }, 500); }
  },
};

async function tracks(url, env) {
  let m = url.match(/deezer\.com\/(?:\w+\/)?(album|playlist)\/(\d+)/);
  if (m) {
    const j = await get(`https://api.deezer.com/${m[1]}/${m[2]}/tracks?limit=100`);
    return { tracks: (j.data || []).filter(x => x.preview).map(x => ({ title: x.title_short || x.title, artist: x.artist.name, preview: x.preview })) };
  }
  const yt = url.match(/[?&]list=([\w-]+)/);
  if (yt && /youtu(\.be|be\.com)/.test(url)) {
    if (!env.YOUTUBE_KEY) throw new Error('ยังไม่ได้ตั้ง YOUTUBE_KEY ใน Worker');
    const j = await get(`https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=45&playlistId=${yt[1]}&key=${env.YOUTUBE_KEY}`);
    if (j.error) throw new Error('YouTube: ' + j.error.message);
    // YouTube only gives titles, so match each one on Deezer to get a 30s preview
    const clean = t => t.split('|')[0]
      .replace(/\(.*?\)|\[.*?\]|【.*?】|[「」]/g, ' ')
      .replace(/\b(official|mv|music video|lyrics?|lyric video|audio|hd|hq|4k|full version|creditless)\b/gi, ' ')
      .replace(/\b(feat|ft)\.?.*$/i, ' ').replace(/\s+/g, ' ').trim();
    const qs = (j.items || []).map(i => i.snippet)
      .filter(s => s && s.title && !/^(Private|Deleted) video$/.test(s.title))
      .map(s => {
        const t = clean(s.title), ch = (s.videoOwnerChannelTitle || '').replace(/ - Topic$/, '');
        return t.includes(' - ') || !ch ? t : `${ch} ${t}`;
      });
    const found = await Promise.all(qs.map(async q => {
      try {
        const d = (await get(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=1`)).data?.[0];
        return d?.preview ? { title: d.title_short || d.title, artist: d.artist.name, preview: d.preview } : null;
      } catch { return null; }
    }));
    const seen = new Set();
    return { tracks: found.filter(t => t && !seen.has(t.preview) && seen.add(t.preview)) };
  }
  m = url.match(/spotify\.com\/(?:intl-\w+\/)?(album|playlist)\/(\w+)/);
  if (!m) throw new Error('รองรับลิงก์ YouTube playlist, Spotify หรือ Deezer (album / playlist)');
  const tr = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { authorization: 'Basic ' + btoa(env.SPOTIFY_ID + ':' + env.SPOTIFY_SECRET), 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const tok = (await tr.json()).access_token;
  if (!tok) throw new Error('Spotify auth ไม่ผ่าน เช็ก SPOTIFY_ID / SPOTIFY_SECRET');
  const H = { authorization: 'Bearer ' + tok };
  const base = `https://api.spotify.com/v1/${m[1]}s/${m[2]}`;
  // Since Feb 2026 playlist contents moved from /tracks to /items; albums still use /tracks
  let j = await get(`${base}/${m[1] === 'playlist' ? 'items' : 'tracks'}?limit=40`, H);
  if (j.error && m[1] === 'playlist') j = await get(`${base}/tracks?limit=40`, H);
  if (j.error) throw new Error(`Spotify ${j.error.status}: ${j.error.message}. แอปโหมด Development อาจถูกจำกัดการอ่านลิงก์นี้ ลองลิงก์ Deezer หรืออัลบั้มแทน`);
  const list = j.items.map(i => i.item || i.track || i).filter(t => t && t.name && t.artists).map(t => ({ title: t.name, artist: t.artists[0].name }));
  // Spotify has no audio, so find each song's 30s preview on Deezer by artist + title
  const out = await Promise.all(list.map(async t => {
    try {
      const q = encodeURIComponent(`artist:"${t.artist}" track:"${t.title}"`);
      const d = (await get(`https://api.deezer.com/search?q=${q}&limit=1`)).data?.[0];
      return d?.preview ? { ...t, preview: d.preview } : null;
    } catch { return null; }
  }));
  return { tracks: out.filter(Boolean) };
}

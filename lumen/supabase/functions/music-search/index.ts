// Supabase Edge Function: searches Spotify or YouTube for the Music panel.
// Secrets (Supabase -> Edge Functions -> Secrets):
//   SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET   from developer.spotify.com/dashboard (needed for Spotify search)
//   YOUTUBE_API_KEY                            a Google Cloud API key with "YouTube Data API v3" on (needed for YouTube search)
// The keys never reach the browser. Only signed-in Flashz users (guests included) can call this.
// YouTube allows about 100 searches a day on the free allowance, so answers are kept for a day
// in the music_search_cache table (see supabase/schema.sql) and reused. Without the table it still works.
import { createClient } from 'npm:@supabase/supabase-js@2.46.2';

const DAY = 24 * 60 * 60 * 1000;
const PER_USER_PER_HOUR = 40; // fresh (uncached) searches one person can make per hour, per server

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

type Item = { kind: string; title: string; sub: string; img: string; url: string };

/* ---------- Spotify ---------- */
let spToken = { v: '', until: 0 };
async function spotifyToken(id: string, secret: string) {
  if (spToken.v && Date.now() < spToken.until) return spToken.v;
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(`${id}:${secret}`), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  if (!r.ok) throw new Error(`spotify-token ${r.status}`);
  const j = await r.json();
  spToken = { v: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
  return spToken.v;
}
async function spotify(q: string): Promise<Item[]> {
  const id = Deno.env.get('SPOTIFY_CLIENT_ID'), secret = Deno.env.get('SPOTIFY_CLIENT_SECRET');
  if (!id || !secret) throw new Error('setup');
  const token = await spotifyToken(id, secret);
  const u = new URL('https://api.spotify.com/v1/search');
  u.searchParams.set('q', q);
  u.searchParams.set('type', 'playlist,album,track');
  u.searchParams.set('limit', '6');
  const r = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) { console.error('Spotify', r.status, (await r.text()).slice(0, 300)); throw new Error(`spotify ${r.status}`); }
  const j = await r.json();
  const img = (a: { url?: string; width?: number }[] = []) => (a.slice().sort((x, y) => (x.width || 0) - (y.width || 0)).find((i) => (i.width || 300) >= 64) || a[0])?.url || '';
  const names = (a: { name?: string }[] = []) => a.map((x) => x.name).filter(Boolean).join(', ');
  const out: Item[] = [];
  for (const p of j.playlists?.items || []) if (p) out.push({ kind: 'playlist', title: p.name, sub: `Playlist \u00b7 ${p.owner?.display_name || 'Spotify'}`, img: img(p.images), url: p.external_urls?.spotify });
  for (const a of j.albums?.items || []) if (a) out.push({ kind: 'album', title: a.name, sub: `Album \u00b7 ${names(a.artists)}`, img: img(a.images), url: a.external_urls?.spotify });
  for (const t of j.tracks?.items || []) if (t) out.push({ kind: 'song', title: t.name, sub: `Song \u00b7 ${names(t.artists)}`, img: img(t.album?.images), url: t.external_urls?.spotify });
  return out.filter((i) => i.url && i.title);
}

/* ---------- YouTube ---------- */
const unescape = (s = '') => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
async function youtube(q: string): Promise<Item[]> {
  const key = Deno.env.get('YOUTUBE_API_KEY');
  if (!key) throw new Error('setup');
  const u = new URL('https://www.googleapis.com/youtube/v3/search');
  u.searchParams.set('part', 'snippet');
  u.searchParams.set('q', q);
  u.searchParams.set('type', 'playlist,video');
  u.searchParams.set('maxResults', '15');
  u.searchParams.set('safeSearch', 'moderate');
  u.searchParams.set('key', key);
  const r = await fetch(u);
  if (!r.ok) {
    const t = await r.text();
    console.error('YouTube', r.status, t.slice(0, 300));
    throw new Error(/quota/i.test(t) ? 'quota' : `youtube ${r.status}`);
  }
  const j = await r.json();
  return (j.items || []).map((it: { id?: { kind?: string; videoId?: string; playlistId?: string }; snippet?: Record<string, any> }) => {
    const s = it.snippet || {}, list = it.id?.playlistId, vid = it.id?.videoId;
    const ch = String(s.channelTitle || '').replace(/ - Topic$/, '');
    return {
      kind: list ? 'playlist' : 'video',
      title: unescape(s.title),
      sub: `${list ? 'Playlist' : 'Video'} \u00b7 ${unescape(ch)}`,
      img: s.thumbnails?.medium?.url || s.thumbnails?.default?.url || '',
      url: list ? `https://www.youtube.com/playlist?list=${list}` : vid ? `https://www.youtube.com/watch?v=${vid}` : '',
    };
  }).filter((i: Item) => i.url && i.title);
}

/* ---------- cache and limits ---------- */
const mem = new Map<string, { at: number; items: Item[] }>();
const recent = new Map<string, number[]>();
function tooMany(user: string) {
  const now = Date.now(), list = (recent.get(user) || []).filter((t) => now - t < 3600_000);
  if (list.length >= PER_USER_PER_HOUR) return true;
  list.push(now); recent.set(user, list); return false;
}
const admin = () => {
  const k = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  return k ? createClient(Deno.env.get('SUPABASE_URL')!, k, { auth: { persistSession: false } }) : null;
};
async function cached(key: string): Promise<Item[] | null> {
  const m = mem.get(key);
  if (m && Date.now() - m.at < DAY) return m.items;
  try {
    const db = admin();
    if (!db) return null;
    const { data } = await db.from('music_search_cache').select('items,at').eq('key', key).maybeSingle();
    if (data && Date.now() - new Date(data.at).getTime() < DAY) { mem.set(key, { at: new Date(data.at).getTime(), items: data.items }); return data.items; }
  } catch { /* no table: fine */ }
  return null;
}
async function keep(key: string, items: Item[]) {
  mem.set(key, { at: Date.now(), items });
  if (mem.size > 500) mem.delete(mem.keys().next().value!);
  try { await admin()?.from('music_search_cache').upsert({ key, items, at: new Date().toISOString() }); } catch { /* no table: fine */ }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return reply({ error: 'Use POST.' }, 405);

  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!);
  const { data: who, error: authErr } = await sb.auth.getUser(token);
  if (authErr || !who?.user) return reply({ error: 'Sign in to Flashz to search for music.' }, 401);

  let body: { q?: unknown; source?: unknown };
  try { body = await req.json(); } catch { return reply({ error: 'Bad request.' }, 400); }
  const q = typeof body.q === 'string' ? body.q.trim().replace(/\s+/g, ' ').slice(0, 100) : '';
  const source = body.source === 'youtube' ? 'youtube' : 'spotify';
  if (!q) return reply({ items: [] });

  const key = `${source}:${q.toLowerCase()}`;
  const hit = await cached(key);
  if (hit) return reply({ items: hit, cached: true });
  if (tooMany(who.user.id)) return reply({ error: 'That\u2019s a lot of searches. Wait a few minutes and try again.' }, 429);

  const name = source === 'youtube' ? 'YouTube' : 'Spotify';
  try {
    const items = source === 'youtube' ? await youtube(q) : await spotify(q);
    await keep(key, items);
    return reply({ items });
  } catch (e) {
    const m = String((e as Error)?.message || e);
    if (m === 'setup') return reply({ error: `${name} search isn\u2019t set up yet: its key is missing on the server.` }, 503);
    if (m === 'quota') return reply({ error: 'YouTube search has used up today\u2019s allowance. Try Spotify, paste a link, or try again tomorrow.' }, 503);
    if (/token 40[01]/.test(m)) return reply({ error: 'The Spotify keys on the server are wrong.' }, 502);
    if (/ 40[03]$/.test(m) && source === 'youtube') return reply({ error: 'The YouTube key on the server is wrong, or the YouTube Data API isn\u2019t turned on for it.' }, 502);
    console.error(name, m);
    return reply({ error: `Couldn\u2019t reach ${name}. Try again in a moment.` }, 502);
  }
});

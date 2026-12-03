// Publicación desde el Hub: el post se guarda con su fecha y hora, y a esa hora el Hub lo publica
// en Instagram (post, carrusel o historia) y/o Facebook con la API oficial de Meta.
// La API de Instagram no programa: publica al momento. Por eso el Hub guarda la cola y el cron
// (cada minuto) publica lo que ya tocó.

import { formToken } from './auth.js';
import { resolveMeta } from './meta.js';

const ver = (env) => env.META_API_VERSION || 'v23.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Hora de Guadalajara (UTC-6 todo el año, sin horario de verano desde 2022) → instante UTC
export const publishAtOf = (date, time) => new Date(`${date}T${time}:00-06:00`).toISOString();

// Permisos que necesita el token para publicar
export const PUBLISH_SCOPES = ['instagram_content_publish', 'pages_manage_posts'];

async function call(env, method, path, params, token) {
  const url = new URL(`https://graph.facebook.com/${ver(env)}/${path}`);
  const body = new URLSearchParams({ ...params, access_token: String(token || env.META_TOKEN || '').trim() });
  let res;
  if (method === 'GET') { for (const [k, v] of body) url.searchParams.set(k, v); res = await fetch(url); }
  else res = await fetch(url, { method, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(friendly(data.error) || `Meta respondió ${res.status}`);
  return data;
}

// Errores de Meta en español y con qué hacer
function friendly(err) {
  if (!err) return '';
  const m = `${err.error_user_msg || err.message || ''}`;
  if (err.code === 10 || err.code === 200 || /permission|permiso/i.test(m)) return 'Meta no dio permiso para publicar en esta cuenta. Revisa que el usuario del sistema tenga control del contenido y que el token incluya instagram_content_publish y pages_manage_posts.';
  if (err.code === 190) return 'El token de Meta ya no es válido. Genera uno nuevo para el usuario del sistema.';
  if (err.code === 9 || err.code === 4 || /limit/i.test(m)) return 'Meta limitó las publicaciones por hoy en esta cuenta. Inténtalo más tarde.';
  if (err.code === 36003 || /aspect ratio/i.test(m)) return 'La imagen no tiene una proporción que acepte Instagram (entre 4:5 y 1.91:1 para feed; 9:16 para historias).';
  if (/image|media|url/i.test(m) && /download|fetch|retriev|format/i.test(m)) return 'Instagram no pudo leer la imagen. Súbela de nuevo en JPG.';
  return `Meta: ${m || 'error ' + err.code}`;
}

// ¿El token tiene los permisos de publicar? (devuelve los que faltan)
export async function missingScopes(env) {
  try {
    const d = await call(env, 'GET', 'me/permissions', {});
    const ok = new Set((d.data || []).filter((p) => p.status === 'granted').map((p) => p.permission));
    return PUBLISH_SCOPES.filter((s) => !ok.has(s));
  } catch {
    return []; // tokens de usuario del sistema no siempre exponen /me/permissions; lo confirma la publicación
  }
}

// Imágenes del post con su link público firmado (Meta las descarga desde el Worker de clientes)
async function imageUrls(env, row) {
  const { results } = await env.DB.prepare('SELECT idx FROM plan_slides WHERE plan_id = ? ORDER BY idx').bind(row.id).all();
  const idxs = results.length ? results.map((r) => r.idx) : row.has_image ? [0] : [];
  const base = env.CLIENT_URL || 'https://strove-clientes.netoogare.workers.dev';
  const v = encodeURIComponent(row.updated_at || '');
  const out = [];
  for (const i of idxs) out.push(`${base}/media/${row.id}/${i}.jpg?k=${await formToken(env, `${row.id}-${i}`, 'media')}&v=${v}`);
  return out;
}

// Espera a que Instagram termine de procesar el contenedor
async function ready(env, id) {
  for (let i = 0; i < 6; i++) {
    const s = await call(env, 'GET', id, { fields: 'status_code' });
    if (s.status_code === 'FINISHED' || !s.status_code) return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error('Instagram no pudo procesar la imagen. Súbela de nuevo en JPG.');
    await sleep(2000);
  }
}

async function toInstagram(env, igId, row, urls) {
  const caption = row.copy || '';
  let creation;
  if (row.format === 'historia') {
    creation = (await call(env, 'POST', `${igId}/media`, { image_url: urls[0], media_type: 'STORIES' })).id;
  } else if (urls.length > 1) {
    if (urls.length > 10) throw new Error(`El carrusel tiene ${urls.length} láminas; Instagram acepta máximo 10 por API.`);
    const kids = [];
    for (const u of urls) kids.push((await call(env, 'POST', `${igId}/media`, { image_url: u, is_carousel_item: 'true' })).id);
    creation = (await call(env, 'POST', `${igId}/media`, { media_type: 'CAROUSEL', children: kids.join(','), caption })).id;
  } else {
    creation = (await call(env, 'POST', `${igId}/media`, { image_url: urls[0], caption })).id;
  }
  await ready(env, creation);
  const { id } = await call(env, 'POST', `${igId}/media_publish`, { creation_id: creation });
  let permalink = null;
  try { permalink = (await call(env, 'GET', id, { fields: 'permalink' })).permalink || null; } catch { /* no es grave */ }
  return { id, permalink };
}

async function toFacebook(env, pageId, pageToken, row, urls) {
  const message = row.copy || '';
  if (urls.length === 1) {
    const r = await call(env, 'POST', `${pageId}/photos`, { url: urls[0], message }, pageToken);
    return { id: r.post_id || r.id };
  }
  const ids = [];
  for (const u of urls) ids.push((await call(env, 'POST', `${pageId}/photos`, { url: u, published: 'false' }, pageToken)).id);
  const r = await call(env, 'POST', `${pageId}/feed`, { message, attached_media: JSON.stringify(ids.map((id) => ({ media_fbid: id }))) }, pageToken);
  return { id: r.id };
}

// Revisa antes de meterlo a la cola. Devuelve el texto del problema o null.
export function cannotPublish(row) {
  if (row.format === 'reel') return 'Los reels necesitan video; por ahora prográmalos en Meta y márcalos como programados.';
  if (row.format === 'historia' && row.network === 'facebook') return 'Las historias solo se publican en Instagram desde el Hub.';
  if (!row.has_image && !row.slides) return 'El post no tiene imagen. Súbela antes de programar.';
  if (!row.time) return 'Ponle hora al post.';
  return null;
}

// Publica un post ya reclamado (publish_state = 'publicando'). Guarda el avance de cada red
// para que un reintento nunca duplique lo que ya salió.
export async function publishPlan(env, row, client) {
  const urls = await imageUrls(env, row);
  if (!urls.length) throw new Error('El post no tiene imagen.');
  const meta = await resolveMeta(env, client);
  const wantIg = row.network !== 'facebook', wantFb = row.network !== 'instagram' && row.format !== 'historia';
  let igId = row.ig_media_id, permalink = row.published_url;
  if (wantIg && !igId) {
    if (!meta.igUserId) throw new Error('El cliente no tiene cuenta de Instagram conectada.');
    const r = await toInstagram(env, meta.igUserId, row, urls);
    igId = r.id; permalink = r.permalink;
    await env.DB.prepare('UPDATE content_plan SET ig_media_id = ?, published_url = ? WHERE id = ?').bind(igId, permalink, row.id).run();
  }
  let fbId = row.fb_post_id;
  if (wantFb && !fbId) {
    const r = await toFacebook(env, meta.pageId, meta.pageToken, row, urls);
    fbId = r.id;
    await env.DB.prepare('UPDATE content_plan SET fb_post_id = ? WHERE id = ?').bind(fbId, row.id).run();
  }
  return { igId, fbId, permalink: permalink || (fbId && !igId ? `https://www.facebook.com/${fbId}` : null) };
}

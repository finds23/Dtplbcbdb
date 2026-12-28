/**
 * DeTodoPeliculas (detodopeliculas.net) - plugin para Nuvio
 * Tema WordPress "dooplay". Flujo:
 *  1. TMDB -> titulo(s) + anio
 *  2. Buscar la pagina en el sitio: /pelicula/<slug>-<anio>/ o /serie/<slug>/
 *     (si el slug directo falla, se usa el buscador del sitio /?s=<titulo>)
 *  3. PELICULAS: la propia pagina trae window.FV2_PL = {post, servers:[{nume, lang}, ...]}
 *     SERIES: cada capitulo es una tarjeta <... class="fv2-epcard" data-season="S"
 *             data-epnum="E" data-ep="<id episodio>" data-servers='[{nume, lang}, ...]'>
 *  4. Por cada servidor: POST /wp-admin/admin-ajax.php
 *       action=doo_player_ajax&post=<id>&nume=<n>&type=movie|tv
 *     -> {embed_url, type}
 *  5. Si type==="dtshcode": embed_url ya es HTML con el reproductor propio del sitio
 *     (trae el .m3u8 directo, con token). Si no, embed_url es el src de un iframe
 *     externo (Vidara, Voe, Streamwish, Streamtape...) que hay que resolver aparte.
 *
 * NOTA IMPORTANTE: este plugin se armo a partir de capturas de pagina (bookmarklet),
 * no se probo todavia contra el sitio real. En especial, el parseo de las tarjetas de
 * episodio de series (fv2-epcard) es el punto mas incierto porque no se vio el HTML
 * real de esa seccion, solo se dedujo de los scripts. Revisar el DIAGNOSTICO si no
 * sale nada: dice exactamente en que paso fallo.
 *
 * MODO DIAGNOSTICO: con DEBUG = true se agrega una tarjeta "DIAGNOSTICO" con cada paso.
 * Poner DEBUG = false cuando ya este confirmado que funciona.
 */

var VERSION = "1.0.1";
var DEBUG = true;

var SITE_BASE = "https://detodopeliculas.net";
var TMDB_API_KEY = "56db0ec297530920213e1503706b81ff";
var TMDB_BASE = "https://api.themoviedb.org/3";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
var MOBILE_UA = "Mozilla/5.0 (Linux; Android 13; moto g82 5G) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36";

// El reproductor "propio" (dtshcode, con el .m3u8 directo) no tiene switch: siempre se intenta.
// Estos son los hosts externos que puede haber en embed_url cuando no es dtshcode.
var ENABLED_SOURCES = {
  Vidara: true,      // confirmado: funciona
  Voe: true,         // sin probar en este sitio (puerto del extractor de otro plugin)
  Streamwish: true,  // sin probar en este sitio
  Streamtape: true   // sin probar en este sitio
};

var LANG_LABELS = {
  LAT: "\uD83C\uDDF2\uD83C\uDDFD LATINO",
  CAST: "\uD83C\uDDEA\uD83C\uDDF8 CASTELLANO",
  SUB: "\uD83C\uDF10 SUBTITULADO"
};
var LANG_ORDER = { LAT: 0, CAST: 1, SUB: 2 };

function normLang(raw) {
  var s = String(raw || "").toLowerCase();
  if (s.indexOf("lat") === 0) return "LAT";
  if (s.indexOf("cas") === 0 || s.indexOf("esp") === 0) return "CAST";
  if (s.indexOf("sub") === 0) return "SUB";
  return "SUB";
}

// ---------- diagnostico ----------
var TRACE = [];
var FAIL = null;
function addTrace(prefix, stage, msg) {
  TRACE.push((prefix + "[" + stage + "] " + msg).replace(/\s+/g, " ").slice(0, 170));
}
function trace(stage, msg) { addTrace("", stage, msg); }
function ok(stage, msg) { addTrace("\u2714 ", stage, msg); }
function fail(stage, msg) { if (!FAIL) FAIL = stage; addTrace("\u2716 ", stage, msg); }
function shortErr(e) { return String((e && e.message) || e).replace(/ en https?:\/\/\S+/, ""); }
function diagnostic(count) {
  if (!DEBUG) return [];
  var lines = ["v" + VERSION].concat(TRACE);
  lines.push(count > 0 ? "\u2192 " + count + " stream(s)" : "\u2192 SIN STREAMS. Fallo en: " + (FAIL || "desconocido"));
  return [{
    name: "DeTodoPeliculas",
    title: "",
    url: SITE_BASE + "/",
    quality: "\uD83D\uDEE0 DIAGNOSTICO (no reproducir)\n" + lines.join("\n"),
    headers: {}
  }];
}

// Muestra lo que devolvio doo_player_ajax. trace() corta a 170 letras, por eso va en trozos.
// S1 y S2 salen completos (hasta 3 trozos); los demas solo el principio, para no llenar la pantalla.
function traceEmbed(tag, emb) {
  var full = String((emb && emb.embed_url) || "").replace(/\s+/g, " ");
  var head = tag + " type=" + (emb && emb.type) + " largo=" + full.length;
  trace("EMBED", head);
  var parts = (tag === "S1" || tag === "S2") ? 3 : 1;
  for (var i = 0; i < parts && i * 140 < full.length; i++) trace("URL", tag + " " + full.slice(i * 140, (i + 1) * 140));
}

// ---------- utilidades ----------
function slugify(text) {
  return String(text || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " y ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
function decodeEntities(s) {
  return String(s || "")
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function getOrigin(url) {
  var m = String(url || "").match(/^(https?:\/\/[^\/?#]+)/i);
  return m ? m[1] : "";
}
function getHost(url) { return getOrigin(url).replace(/^https?:\/\//i, "").toLowerCase(); }
function absUrl(u, base) {
  u = String(u || "").trim();
  if (/^\/\//.test(u)) return "https:" + u;
  if (/^\//.test(u)) return getOrigin(base) + u;
  return u;
}

// Extrae un objeto JSON balanceado a partir de "window.ALGO=" (ignora llaves dentro de strings)
// NOTA: solo sirve si el objeto es JSON estricto. window.FV2_PL NO lo es (claves sin comillas,
// como "post:892773"): para eso se usa extractBalancedArray sobre el campo "servers" en particular,
// que si viene como JSON valido (lo arma PHP con json_encode).
function extractBalancedJSON(text, marker) {
  var idx = String(text || "").indexOf(marker);
  if (idx === -1) return null;
  var start = text.indexOf("{", idx);
  if (start === -1) return null;
  var depth = 0, inStr = false, strCh = "", esc = false;
  for (var i = start; i < text.length; i++) {
    var c = text[i];
    if (inStr) {
      if (esc) { esc = false; }
      else if (c === "\\") { esc = true; }
      else if (c === strCh) { inStr = false; }
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; strCh = c; continue; }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch (e) { return null; }
      }
    }
  }
  return null;
}

// Igual que extractBalancedJSON pero para un arreglo "campo:[...]" buscado desde fromIndex.
function extractBalancedArray(text, fieldName, fromIndex) {
  text = String(text || "");
  var idx = text.indexOf(fieldName, fromIndex || 0);
  if (idx === -1) return null;
  var start = text.indexOf("[", idx);
  if (start === -1) return null;
  var depth = 0, inStr = false, strCh = "", esc = false;
  for (var i = start; i < text.length; i++) {
    var c = text[i];
    if (inStr) {
      if (esc) { esc = false; }
      else if (c === "\\") { esc = true; }
      else if (c === strCh) { inStr = false; }
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; strCh = c; continue; }
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch (e) { return null; }
      }
    }
  }
  return null;
}

// ---------- red (con cookies de sesion, para el 403 tipo Cloudflare) ----------
var SESSION_COOKIES = "";

function withCookies(headers) {
  var h = {};
  for (var k in headers) if (headers.hasOwnProperty(k)) h[k] = headers[k];
  if (SESSION_COOKIES) h["Cookie"] = SESSION_COOKIES;
  return h;
}
// Junta cualquier Set-Cookie de la respuesta con lo que ya se tenia (no lo reemplaza entero).
function mergeSetCookie(resp) {
  var lines = null;
  try {
    if (resp.headers && typeof resp.headers.getSetCookie === "function") {
      var arr = resp.headers.getSetCookie();
      if (arr && arr.length) lines = arr;
    }
  } catch (e) { /* runtime sin getSetCookie */ }
  if (!lines) {
    var single = resp.headers && resp.headers.get ? resp.headers.get("set-cookie") : null;
    if (single) lines = [single];
  }
  if (!lines || !lines.length) return;
  var jar = {};
  if (SESSION_COOKIES) {
    SESSION_COOKIES.split(";").forEach(function (p) {
      p = p.trim(); if (!p) return;
      var i = p.indexOf("=");
      if (i > 0) jar[p.slice(0, i)] = p.slice(i + 1);
    });
  }
  lines.forEach(function (line) {
    var first = String(line).split(";")[0];
    var i = first.indexOf("=");
    if (i > 0) jar[first.slice(0, i).trim()] = first.slice(i + 1).trim();
  });
  var parts = [];
  for (var k2 in jar) parts.push(k2 + "=" + jar[k2]);
  SESSION_COOKIES = parts.join("; ");
}
async function doFetch(url, opts) {
  opts = opts || {};
  var isSite = String(url).indexOf(SITE_BASE) === 0;
  var resp = await fetch(url, {
    method: opts.method || "GET",
    headers: isSite ? withCookies(opts.headers || {}) : (opts.headers || {}),
    body: opts.body,
    redirect: "follow"
  });
  if (isSite) mergeSetCookie(resp);
  return resp;
}
async function fetchRaw(url, headers) {
  var response = await doFetch(url, { headers: headers });
  if (!response.ok) throw new Error("HTTP " + response.status + " en " + url);
  return await response.text();
}
function buildPageHeaders(referer) {
  return {
    "User-Agent": MOBILE_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "es-MX,es;q=0.9,en;q=0.8",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": referer ? "same-origin" : "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
    "Referer": referer || (SITE_BASE + "/")
  };
}
// Primero se visita la portada para conseguir las cookies de sesion (tipo Cloudflare)
// antes de pedir nada mas; si el sitio no pone cookies no pasa nada, sigue igual.
async function primeSession() {
  try {
    await fetchRaw(SITE_BASE + "/", buildPageHeaders(null));
    ok("SESION", SESSION_COOKIES ? "cookies obtenidas" : "sin cookies (el sitio no mando ninguna)");
  } catch (e) {
    trace("SESION", "portada: " + shortErr(e));
  }
}

// ---------- TMDB ----------
async function getTMDBTitles(tmdbId, type) {
  var kind = type === "movie" ? "movie" : "tv";
  var langs = ["es-MX", "en-US"];
  var titles = [], year = null;
  for (var i = 0; i < langs.length; i++) {
    try {
      var txt = await fetchRaw(TMDB_BASE + "/" + kind + "/" + tmdbId + "?api_key=" + TMDB_API_KEY + "&language=" + langs[i], { "User-Agent": UA, "Accept": "application/json" });
      var j = JSON.parse(txt);
      if (!j || j.success === false) continue;
      var t1 = kind === "movie" ? j.title : j.name;
      var t2 = kind === "movie" ? j.original_title : j.original_name;
      if (t1 && titles.indexOf(t1) === -1) titles.push(t1);
      if (t2 && titles.indexOf(t2) === -1) titles.push(t2);
      if (!year) {
        var d = kind === "movie" ? j.release_date : j.first_air_date;
        if (d) year = parseInt(String(d).slice(0, 4), 10);
      }
    } catch (e) { trace("TMDB", langs[i] + ": " + shortErr(e)); }
  }
  return { titles: titles, year: year };
}

// ---------- buscador del sitio (?s=) ----------
function extractSearchLinks(html, kind) {
  var re = new RegExp("href=[\"']?(?:https?:\\/\\/detodopeliculas\\.net)?\\/" + kind + "\\/([a-z0-9-]+)(?=[\"'\\/?#\\s>])", "gi");
  var out = [], m;
  while ((m = re.exec(String(html || ""))) !== null) if (out.indexOf(m[1]) === -1) out.push(m[1]);
  return out;
}
async function searchSite(title, kind) {
  var html = await fetchRaw(SITE_BASE + "/?s=" + encodeURIComponent(title), buildPageHeaders(SITE_BASE + "/"));
  return extractSearchLinks(html, kind);
}

// ---------- pagina de pelicula ----------
async function findMoviePage(info) {
  var slugs = [];
  info.titles.forEach(function (t) {
    var s = slugify(t);
    if (!s) return;
    if (info.year) slugs.push(s + "-" + info.year);
    slugs.push(s);
  });
  for (var i = 0; i < slugs.length && i < 6; i++) {
    try {
      var html = await fetchRaw(SITE_BASE + "/pelicula/" + slugs[i] + "/", buildPageHeaders(null));
      if (/pvcArgsFrontend|FV2_PL/.test(html)) { ok("PELICULA", "slug directo " + slugs[i]); return { html: html, url: SITE_BASE + "/pelicula/" + slugs[i] + "/" }; }
      trace("PELICULA", "slug " + slugs[i] + ": pagina sin FV2_PL");
    } catch (e) { trace("PELICULA", "slug " + slugs[i] + ": " + shortErr(e)); }
  }
  trace("PELICULA", "sin match directo, probando buscador");
  for (var k = 0; k < Math.min(info.titles.length, 3); k++) {
    try {
      var found = await searchSite(info.titles[k], "pelicula");
      var sameYear = info.year ? found.filter(function (s) { return s.indexOf("-" + info.year) !== -1; }) : [];
      var order = sameYear.concat(found.filter(function (s) { return sameYear.indexOf(s) === -1; })).slice(0, 4);
      trace("PELICULA", "buscador '" + info.titles[k] + "': " + (order.join(", ") || "sin enlaces /pelicula/"));
      for (var j = 0; j < order.length; j++) {
        try {
          var html2 = await fetchRaw(SITE_BASE + "/pelicula/" + order[j] + "/", buildPageHeaders(SITE_BASE + "/?s=" + encodeURIComponent(info.titles[k])));
          if (/pvcArgsFrontend|FV2_PL/.test(html2)) { ok("PELICULA", "slug " + order[j] + " (buscador)"); return { html: html2, url: SITE_BASE + "/pelicula/" + order[j] + "/" }; }
        } catch (e2) { /* probar el siguiente */ }
      }
    } catch (e3) { trace("PELICULA", "buscador: " + shortErr(e3)); }
  }
  return null;
}

// ---------- pagina de serie ----------
async function findSeriesPage(info) {
  var slugs = info.titles.map(slugify).filter(Boolean);
  for (var i = 0; i < slugs.length && i < 6; i++) {
    try {
      var html = await fetchRaw(SITE_BASE + "/serie/" + slugs[i] + "/", buildPageHeaders(null));
      if (/fv2-epcard|pvcArgsFrontend/.test(html)) { ok("SERIE", "slug directo " + slugs[i]); return { html: html, url: SITE_BASE + "/serie/" + slugs[i] + "/" }; }
      trace("SERIE", "slug " + slugs[i] + ": pagina sin fv2-epcard");
    } catch (e) { trace("SERIE", "slug " + slugs[i] + ": " + shortErr(e)); }
  }
  trace("SERIE", "sin match directo, probando buscador");
  for (var k = 0; k < Math.min(info.titles.length, 3); k++) {
    try {
      var found = await searchSite(info.titles[k], "serie");
      trace("SERIE", "buscador '" + info.titles[k] + "': " + (found.join(", ") || "sin enlaces /serie/"));
      for (var j = 0; j < Math.min(found.length, 4); j++) {
        try {
          var html2 = await fetchRaw(SITE_BASE + "/serie/" + found[j] + "/", buildPageHeaders(SITE_BASE + "/?s=" + encodeURIComponent(info.titles[k])));
          if (/fv2-epcard|pvcArgsFrontend/.test(html2)) { ok("SERIE", "slug " + found[j] + " (buscador)"); return { html: html2, url: SITE_BASE + "/serie/" + found[j] + "/" }; }
        } catch (e2) { /* probar el siguiente */ }
      }
    } catch (e3) { trace("SERIE", "buscador: " + shortErr(e3)); }
  }
  return null;
}

// ---------- tarjeta del episodio dentro de la pagina de serie ----------
function parseAttrs(tagHtml) {
  var attrs = {};
  var re = /([a-zA-Z0-9_-]+)\s*=\s*"([^"]*)"|([a-zA-Z0-9_-]+)\s*=\s*'([^']*)'/g;
  var m;
  while ((m = re.exec(tagHtml)) !== null) {
    var name = (m[1] || m[3] || "").toLowerCase();
    var val = m[2] !== undefined ? m[2] : m[4];
    attrs[name] = decodeEntities(val);
  }
  return attrs;
}
function findEpisodeCard(html, season, episode) {
  var re = /<[a-z0-9]+\b[^>]*class=["'][^"']*fv2-epcard[^"']*["'][^>]*>/gi;
  var m;
  while ((m = re.exec(String(html || ""))) !== null) {
    var attrs = parseAttrs(m[0]);
    var s = parseInt(attrs["data-season"], 10);
    var e = parseInt(attrs["data-epnum"], 10);
    if (s === season && e === episode) return attrs;
  }
  return null;
}

// ---------- doo_player_ajax ----------
async function fetchEmbed(postId, nume, type, pageUrl) {
  var body = "action=doo_player_ajax&post=" + encodeURIComponent(postId) + "&nume=" + encodeURIComponent(nume) + "&type=" + type;
  var resp = await doFetch(SITE_BASE + "/wp-admin/admin-ajax.php", {
    method: "POST",
    headers: {
      "User-Agent": MOBILE_UA,
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
      "Accept": "application/json, text/javascript, */*; q=0.01",
      "Referer": pageUrl,
      "Origin": SITE_BASE
    },
    body: body
  });
  var txt = await resp.text();
  if (!resp.ok) throw new Error("HTTP " + resp.status + " en doo_player_ajax");
  var j = JSON.parse(txt);
  if (!j || !j.embed_url) throw new Error("sin embed_url: " + txt.slice(0, 80));
  return j;
}

// ---------- reproductor "propio" del sitio (type: dtshcode): el html ya trae el .m3u8 ----------
function extractPropio(html) {
  var out = [], seen = {};
  var re = /https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/g;
  var m;
  while ((m = re.exec(String(html || ""))) !== null) {
    var u = m[0].replace(/\\\//g, "/");
    if (seen[u]) continue;
    seen[u] = true;
    out.push({ url: u, headers: { "User-Agent": UA, "Referer": SITE_BASE + "/" }, type: "hls" });
  }
  return out;
}

// ---------- deteccion de host externo ----------
function detectSource(url) {
  var host = getHost(url);
  if (host.indexOf("vidara") !== -1) return "Vidara";
  if (/(^|\.)voe\./.test(host) || host.indexOf("voe") === 0) return "Voe";
  if (/wish|vidhide|filelions|hglink|dhcplay|streamhg|swish|lulu|vibuxer|hgcloud/.test(host)) return "Streamwish";
  if (/streamtape|tapecontent|strtape|stape|tape\./.test(host)) return "Streamtape";
  return null;
}

// Vidara: POST /api/stream {filecode, device} -> {streaming_url}  [confirmado que funciona]
function extractVidara(embedUrl) {
  var origin = getOrigin(embedUrl);
  var filecode = embedUrl.split(/[?#]/)[0].split("/").filter(Boolean).pop();
  if (!origin || !filecode) return Promise.reject(new Error("Vidara: URL de embed invalida"));
  return fetch(origin + "/api/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA, "Referer": embedUrl, "Origin": origin },
    body: JSON.stringify({ filecode: filecode, device: "web" })
  }).then(function (resp) {
    if (!resp.ok) throw new Error("Vidara API HTTP " + resp.status);
    return resp.json();
  }).then(function (data) {
    if (!data.streaming_url) throw new Error("Vidara: sin streaming_url");
    return [{ url: data.streaming_url, headers: { "Referer": origin + "/", "User-Agent": UA }, type: "hls" }];
  });
}

// --- Voe / Streamwish / Streamtape: portados de otro plugin (flixcorn), sin probar aqui ---
function b64decode(input) {
  var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var str = String(input).replace(/[^A-Za-z0-9+\/]/g, "");
  var out = "", buffer = 0, bits = 0;
  for (var i = 0; i < str.length; i++) {
    buffer = (buffer << 6) | chars.indexOf(str.charAt(i));
    bits += 6;
    if (bits >= 8) { bits -= 8; out += String.fromCharCode((buffer >> bits) & 255); buffer &= (1 << bits) - 1; }
  }
  return out;
}
function rot13(s) {
  return s.replace(/[a-zA-Z]/g, function (c) {
    var base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
}
function voeDecode(enc) {
  var s = rot13(String(enc));
  ["@$", "^^", "~@", "%?", "*~", "!!", "#&"].forEach(function (p) { s = s.split(p).join("_"); });
  s = s.split("_").join("");
  s = b64decode(s);
  var shifted = "";
  for (var i = 0; i < s.length; i++) shifted += String.fromCharCode(s.charCodeAt(i) - 3);
  s = shifted.split("").reverse().join("");
  s = b64decode(s);
  return JSON.parse(s);
}
function voeParse(html) {
  var m = html.match(/<script[^>]+type=["']application\/json["'][^>]*>\s*(\[[\s\S]*?\])\s*<\/script>/i);
  if (m) {
    try {
      var arr = JSON.parse(m[1]);
      var data = voeDecode(typeof arr[0] === "string" ? arr[0] : m[1]);
      var u = data.source || data.direct_access_url || data.file;
      if (u) return { url: u, type: /\.m3u8/i.test(u) ? "hls" : "mp4" };
    } catch (e) { /* no se pudo decodificar */ }
  }
  var s = html.match(/<source[^>]+src=["']([^"']+)["']/i);
  if (s && /^https?:/i.test(s[1])) return { url: s[1], type: /\.m3u8/i.test(s[1]) ? "hls" : "mp4" };
  return null;
}
function extractVoe(embedUrl) {
  return fetchRaw(embedUrl, { "User-Agent": UA, "Referer": embedUrl }).then(function (html) {
    var found = voeParse(html);
    if (!found) throw new Error("Voe: no se encontro el video");
    var origin = getOrigin(embedUrl);
    return [{ url: found.url, headers: { "Referer": origin + "/", "User-Agent": UA }, type: found.type }];
  });
}
var PACKED_RE = /eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('([\s\S]*?)',\s*(\d+),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/;
function unpackPacked(html) {
  var m = html.match(PACKED_RE);
  if (!m) return null;
  var p = m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  var a = parseInt(m[2], 10), c = parseInt(m[3], 10), k = m[4].split("|");
  function e(n) { return (n < a ? "" : e(parseInt(n / a, 10))) + ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36)); }
  var d = {};
  while (c--) d[e(c)] = k[c] || e(c);
  return p.replace(/\b\w+\b/g, function (w) { return d[w] || w; });
}
function extractWish(embedUrl) {
  return fetchRaw(embedUrl, { "User-Agent": MOBILE_UA, "Referer": SITE_BASE + "/", "Accept-Language": "es-419,es;q=0.9" }).then(function (html) {
    var origin = getOrigin(embedUrl);
    var js = html;
    var unpacked = unpackPacked(html);
    if (unpacked) js = unpacked + "\n" + html;
    js = js.replace(/\\\//g, "/");
    var out = [], seen = {};
    function add(u) {
      u = absUrl(u, origin);
      if (!/^https?:/i.test(u) || seen[u]) return;
      seen[u] = true;
      out.push({ url: u, headers: { "Referer": origin + "/", "Origin": origin, "User-Agent": MOBILE_UA }, type: "hls" });
    }
    var re = /["']?(hls\d?)["']?\s*:\s*["']([^"']+)["']/g, m;
    while ((m = re.exec(js)) !== null) add(m[2]);
    if (!out.length) {
      var f = /file\s*:\s*["']([^"']+\.m3u8[^"']*)["']/g;
      while ((m = f.exec(js)) !== null) add(m[1]);
    }
    if (!out.length) throw new Error("Streamwish: no se encontro ningun hls");
    return out;
  });
}
function extractStreamtape(embedUrl) {
  return fetchRaw(embedUrl, { "User-Agent": UA, "Referer": embedUrl }).then(function (html) {
    var m = html.match(/id=["']robotlink["'][^>]*>([^<]*)</) || html.match(/id=["']botlink["'][^>]*>([^<]*)</);
    if (!m) throw new Error("Streamtape: no se encontro el link");
    var link = m[1].trim();
    if (!/^https?:/.test(link)) link = "https:" + link;
    return [{ url: link, headers: { "User-Agent": UA, "Referer": embedUrl }, type: "mp4" }];
  });
}
var EXTRACTORS = { Vidara: extractVidara, Voe: extractVoe, Streamwish: extractWish, Streamtape: extractStreamtape };

// ---------- resolver un servidor ya con embed_url ----------
// refererUrl: la pagina de la pelicula/episodio, para pedir el embed "propio" con el Referer correcto.
async function resolveEmbed(embedResult, tag, refererUrl) {
  traceEmbed(tag, embedResult);
  if (embedResult.type === "dtshcode") {
    var list = extractPropio(embedResult.embed_url);
    if (!list.length) { fail("SERVIDOR", tag + " (propio, dtshcode): sin m3u8 en el html"); return null; }
    ok("SERVIDOR", tag + " (propio): " + list.length + " enlace(s)");
    list.forEach(function (v) { v._label = "Servidor propio"; });
    return list;
  }

  var host = getHost(embedResult.embed_url);
  var siteHost = getHost(SITE_BASE);

  // El reproductor "propio": el embed_url es una pagina DEL MISMO SITIO (no un host externo).
  // Esa pagina trae adentro el <video>/hls.js con el .m3u8 real (con su token). Hay que entrar
  // a buscarlo, no alcanza con mirar el host del iframe.
  if (!host || host === siteHost) {
    try {
      var embedPageUrl = absUrl(embedResult.embed_url, SITE_BASE);
      var html = await fetchRaw(embedPageUrl, buildPageHeaders(refererUrl));
      var list2 = extractPropio(html);
      if (!list2.length) { fail("SERVIDOR", tag + " (propio): sin m3u8 en " + embedPageUrl); return null; }
      ok("SERVIDOR", tag + " (propio): " + list2.length + " enlace(s)");
      list2.forEach(function (v) { v._label = "Servidor propio"; });
      return list2;
    } catch (e) {
      fail("SERVIDOR", tag + " (propio): " + shortErr(e));
      return null;
    }
  }

  var source = detectSource(embedResult.embed_url);
  if (!source || !ENABLED_SOURCES[source]) {
    trace("SERVIDOR", tag + ": host " + host + (source ? " (" + source + " deshabilitado)" : " (desconocido)"));
    return null;
  }
  try {
    var res = await EXTRACTORS[source](embedResult.embed_url);
    var list3 = Array.isArray(res) ? res : [res];
    ok("SERVIDOR", tag + " (" + source + "): " + list3.length + " enlace(s)");
    list3.forEach(function (v) { v._label = source; });
    return list3;
  } catch (e) {
    fail("SERVIDOR", tag + " (" + source + "): " + shortErr(e));
    return null;
  }
}

function buildQuality(label, langCode) {
  var lang = LANG_LABELS[langCode] || ("\uD83C\uDF10 " + langCode);
  var rank = LANG_ORDER[langCode] != null ? LANG_ORDER[langCode] : 9;
  return rank + " " + lang + " \u00B7 " + label + "\nHD | WEB-DL";
}
function sortStreams(list) {
  return list.map(function (st, i) { return { st: st, i: i }; })
    .sort(function (a, b) { return (a.st._rank - b.st._rank) || (a.i - b.i); })
    .map(function (x) { var s = x.st; delete s._rank; return s; });
}
function finish(streams) {
  if (!streams.length) return DEBUG ? diagnostic(0) : [];
  if (DEBUG) return streams.concat(diagnostic(streams.length));
  return streams;
}

// ---------- principal ----------
async function getStreamsAsync(tmdbId, type, season, episode) {
  TRACE = [];
  FAIL = null;
  SESSION_COOKIES = "";
  try {
    if (type !== "movie" && type !== "tv") { trace("INICIO", "tipo '" + type + "' sin soporte"); return finish([]); }
    await primeSession();
    var info = await getTMDBTitles(tmdbId, type);
    if (!info.titles.length) { fail("TMDB", "sin titulos"); return finish([]); }
    trace("TMDB", info.titles.join(" | ") + (info.year ? " (" + info.year + ")" : ""));

    var jobs = [];

    if (type === "movie") {
      var page = await findMoviePage(info);
      if (!page) { fail("PELICULA", "no se encontro la pagina"); return finish([]); }
      var fvIdx = page.html.indexOf("window.FV2_PL=");
      var postId = null, plServers = null;
      if (fvIdx !== -1) {
        var mPost = /post\s*:\s*(\d+)/.exec(page.html.slice(fvIdx, fvIdx + 200));
        if (mPost) postId = mPost[1];
        plServers = extractBalancedArray(page.html, "servers", fvIdx);
      }
      if (!postId) { var mPid = /"postID":(\d+)/.exec(page.html); if (mPid) postId = mPid[1]; }
      if (!postId || !plServers || !plServers.length) { fail("PELICULA", "sin FV2_PL.servers en la pagina"); return finish([]); }
      trace("PELICULA", postId + ": " + plServers.length + " servidor(es)");
      plServers.forEach(function (s) {
        var tag = "S" + s.nume;
        var lang = normLang(s.lang);
        jobs.push(
          fetchEmbed(postId, s.nume, "movie", page.url)
            .then(function (emb) { return resolveEmbed(emb, tag, page.url); })
            .then(function (list) { return { list: list, lang: lang }; })
            .catch(function (e) { fail("SERVIDOR", tag + ": " + shortErr(e)); return null; })
        );
      });
    } else {
      var spage = await findSeriesPage(info);
      if (!spage) { fail("SERIE", "no se encontro la pagina"); return finish([]); }
      var s0 = parseInt(season, 10) || 1, e0 = parseInt(episode, 10) || 1;
      var card = findEpisodeCard(spage.html, s0, e0);
      if (!card) { fail("EPISODIO", "no se encontro la tarjeta T" + s0 + "E" + e0); return finish([]); }
      var epId = card["data-ep"];
      var servers = [];
      try { servers = JSON.parse(card["data-servers"] || "[]"); } catch (e) { /* queda vacio */ }
      if (!epId || !servers.length) { fail("EPISODIO", "sin data-ep/data-servers en la tarjeta"); return finish([]); }
      trace("EPISODIO", epId + ": " + servers.length + " servidor(es)");
      servers.forEach(function (s) {
        var tag = "S" + s.nume;
        var lang = normLang(s.lang);
        jobs.push(
          fetchEmbed(epId, s.nume, "tv", spage.url)
            .then(function (emb) { return resolveEmbed(emb, tag, spage.url); })
            .then(function (list) { return { list: list, lang: lang }; })
            .catch(function (e) { fail("SERVIDOR", tag + ": " + shortErr(e)); return null; })
        );
      });
    }

    var done = await Promise.all(jobs);
    var streams = [];
    done.forEach(function (r) {
      if (!r || !r.list) return;
      r.list.forEach(function (v) {
        streams.push({
          name: "DeTodoPeliculas",
          title: "",
          url: v.url,
          quality: buildQuality(v._label || "Servidor", r.lang),
          headers: v.headers || {},
          type: v.type,
          _rank: LANG_ORDER[r.lang] != null ? LANG_ORDER[r.lang] : 9
        });
      });
    });
    return finish(sortStreams(streams));
  } catch (err) {
    fail("GENERAL", shortErr(err));
    return finish([]);
  }
}

exports.getStreams = function (tmdbId, type, season, episode) {
  return getStreamsAsync(tmdbId, type, season, episode).catch(function () { return []; });
};
if (typeof globalThis !== "undefined") globalThis.getStreams = exports.getStreams;

exports._test = {
  slugify: slugify,
  extractBalancedJSON: extractBalancedJSON,
  extractBalancedArray: extractBalancedArray,
  mergeSetCookie: mergeSetCookie,
  buildPageHeaders: buildPageHeaders,
  extractSearchLinks: extractSearchLinks,
  parseAttrs: parseAttrs,
  findEpisodeCard: findEpisodeCard,
  extractPropio: extractPropio,
  traceEmbed: traceEmbed,
  getTrace: function () { return TRACE; },
  detectSource: detectSource,
  buildQuality: buildQuality
};

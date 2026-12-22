// Cloudflare Pages Functions 공용 유틸
// (외부 API 호출·캐시·한국 시간 포맷·JSON 응답)

export const KST_MS = 9 * 3600 * 1000;

export function nowIso() {
  return new Date(Date.now() + KST_MS).toISOString().slice(0, 19) + "+09:00";
}

export function isoFromMs(ms) {
  if (!ms) return null;
  return new Date(ms + KST_MS).toISOString().slice(0, 19) + "+09:00";
}

export function isoFromSec(sec) {
  if (!sec) return null;
  return isoFromMs(sec * 1000);
}

export function num(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string") {
    value = value.replace(/,/g, "").replace(/ /g, "").replace(/%/g, "");
    if (value === "" || value === "-" || value === "N/A" || value === "null" || value === "None") return null;
  }
  const f = Number(value);
  if (!isFinite(f)) return null;
  return f;
}

export function roundTo(value, nd = 2) {
  if (value === null || value === undefined) return null;
  const f = Number(value);
  if (!isFinite(f)) return null;
  const m = Math.pow(10, nd);
  return Math.round(f * m) / m;
}

export function intOf(value) {
  const f = num(value);
  return f === null ? null : Math.trunc(f);
}

export function grade(rec) {
  const v = num(rec);
  if (v === null) return null;
  if (v >= 0.5) return 4;
  if (v >= 0.1) return 3;
  if (v > -0.1) return 2;
  if (v > -0.5) return 1;
  return 0;
}

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
};

export function jsonResponse(payload, status = 200, extraHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS,
  });
}

export function textJsonResponse(text, status = 200, extraHeaders) {
  return new Response(text, {
    status,
    headers: extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS,
  });
}

export function byteLength(str) {
  try { return new TextEncoder().encode(str).length; } catch (e) { return str.length * 3; }
}

// ---------------------------------------------------------------------------
// 메모리 캐시 (같은 isolate 안에서 요청 사이에 재사용)
// ---------------------------------------------------------------------------
const MEM = new Map();

export function memGet(key) {
  const e = MEM.get(key);
  if (!e) return null;
  if (Date.now() > e.exp) { MEM.delete(key); return null; }
  return e.v;
}

export function memSet(key, value, ttlSec) {
  if (MEM.size > 80) {
    const first = MEM.keys().next().value;
    if (first !== undefined) MEM.delete(first);
  }
  MEM.set(key, { v: value, exp: Date.now() + Math.max(1, ttlSec) * 1000 });
  return value;
}

function edgeCache() {
  try {
    if (typeof caches !== "undefined" && caches && caches.default) return caches.default;
  } catch (e) {}
  return null;
}

function isNonEmpty(v) {
  if (v === null || v === undefined || v === false) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

// 메모리 캐시 → (있으면) Cloudflare Cache API → 실제 조회 순서.
// fn 이 null/undefined/빈 객체를 돌려주면 캐시하지 않는다.
export async function edgeMemo(key, ttlSec, fn, opts = {}) {
  const hit = memGet(key);
  if (hit !== null) return hit;
  const cache = edgeCache();
  const cacheKey = "https://edge-cache.market-board.internal/" + key;
  if (cache) {
    try {
      const r = await cache.match(new Request(cacheKey));
      if (r) {
        const v = await r.json();
        memSet(key, v, Math.min(ttlSec, 300));
        return v;
      }
    } catch (e) {}
  }
  const v = await fn();
  const ok = opts.acceptEmpty ? (v !== null && v !== undefined) : isNonEmpty(v);
  if (ok) {
    memSet(key, v, ttlSec);
    if (cache && ttlSec >= 15) {
      try {
        await cache.put(
          new Request(cacheKey),
          new Response(JSON.stringify(v), {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "max-age=" + Math.max(1, Math.floor(ttlSec)),
            },
          })
        );
      } catch (e) {}
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// fetch 헬퍼
// ---------------------------------------------------------------------------
export const UA = "Mozilla/5.0";
export const JSON_HEADERS_FETCH = { "User-Agent": UA, "Accept": "application/json,text/plain,*/*" };
export const TV_HEADERS = {
  "User-Agent": UA,
  "Content-Type": "application/json",
  "Accept": "application/json",
};
export const NEWS_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
  "Accept": "application/json, application/rss+xml, application/xml, text/xml, */*",
  "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
};

// Workers 무료 플랜은 요청당 동시에 열 수 있는 외부 연결이 6개까지 — 넘치는 요청은 줄 세워 보낸다
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push((async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        try { out[i] = await fn(items[i], i); } catch (e) { out[i] = null; }
      }
    })());
  }
  await Promise.all(workers);
  return out;
}

export async function fetchWithTimeout(url, init = {}, timeoutMs = 5000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, Math.max(200, timeoutMs));
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson(url, init = {}, timeoutMs = 5000) {
  const res = await fetchWithTimeout(url, init, timeoutMs);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return await res.json();
}

export async function fetchText(url, init = {}, timeoutMs = 5000) {
  const res = await fetchWithTimeout(url, init, timeoutMs);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return await res.text();
}

export async function postTv(url, body, timeoutMs = 5000) {
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: TV_HEADERS,
    body: JSON.stringify(body),
  }, timeoutMs);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return await res.json();
}

// Cloudflare Pages 정적 자산(data.json) fallback.
// /upbit/api/load → new URL('../data.json', …) → /upbit/data.json
export async function assetFallback(context) {
  try {
    const target = new URL("../data.json", context.request.url).toString();
    if (context.env && context.env.ASSETS && typeof context.env.ASSETS.fetch === "function") {
      const r = await context.env.ASSETS.fetch(target);
      if (r && r.ok) {
        const body = await r.text();
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
            "X-Market-Fallback": "data.json",
          },
        });
      }
    }
  } catch (e) {}
  return jsonResponse({ error: "데이터를 불러오지 못했어요" }, 502);
}

export function assetFallbackJson(context) {
  try {
    const target = new URL("../data.json", context.request.url).toString();
    if (context.env && context.env.ASSETS && typeof context.env.ASSETS.fetch === "function") {
      return context.env.ASSETS.fetch(target).then((r) => (r && r.ok ? r.json() : null)).catch(() => null);
    }
  } catch (e) {}
  return Promise.resolve(null);
}

export async function serve(context, builder) {
  try {
    const out = await builder(context);
    if (typeof out === "string") return textJsonResponse(out);
    if (out !== null && out !== undefined) return jsonResponse(out);
  } catch (e) {
    // 아래 data.json fallback 으로 넘어간다
  }
  return assetFallback(context);
}

// 최종 응답 JSON 문자열을 메모리+Cache API 에 통째로 캐싱 — 무료 플랜 CPU 10ms 안에서
// 같은 스냅샷을 반복 요청할 때 JSON.stringify 조차 하지 않는다.
export async function cachedJsonString(key, ttlSec, builder) {
  const memKey = "str:" + key;
  const hit = memGet(memKey);
  if (hit !== null) return hit;
  const cache = edgeCache();
  const cacheUrl = "https://edge-cache.market-board.internal/" + key;
  if (cache) {
    try {
      const r = await cache.match(new Request(cacheUrl));
      if (r) {
        const t = await r.text();
        memSet(memKey, t, Math.min(ttlSec, 300));
        return t;
      }
    } catch (e) {}
  }
  const v = await builder();
  if (v === null || v === undefined) return null;
  const str = typeof v === "string" ? v : JSON.stringify(v);
  memSet(memKey, str, ttlSec);
  if (cache) {
    try {
      await cache.put(
        new Request(cacheUrl),
        new Response(str, {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "max-age=" + Math.max(1, Math.floor(ttlSec)),
          },
        })
      );
    } catch (e) {}
  }
  return str;
}

export async function putJsonStringCache(key, ttlSec, str) {
  memSet("str:" + key, str, ttlSec);
  const cache = edgeCache();
  if (!cache) return;
  try {
    await cache.put(
      new Request("https://edge-cache.market-board.internal/" + key),
      new Response(str, {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "max-age=" + Math.max(1, Math.floor(ttlSec)),
        },
      })
    );
  } catch (e) {}
}

// ---------------------------------------------------------------------------
// 텍스트·시간 유틸 (뉴스)
// ---------------------------------------------------------------------------
const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  hellip: "…", middot: "·", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™",
};

export function decodeEntities(s) {
  if (!s) return "";
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-zA-Z]+);/g, (m, code) => {
    try {
      if (code[0] === "#") {
        const cp = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        if (isFinite(cp) && cp > 0) return String.fromCodePoint(cp);
        return m;
      }
      const low = code.toLowerCase();
      if (NAMED_ENTITIES[low] !== undefined) return NAMED_ENTITIES[low];
    } catch (e) {}
    return m;
  });
}

export function stripCdata(s) {
  if (!s) return "";
  let out = String(s).trim();
  if (out.startsWith("<![CDATA[") && out.endsWith("]]>")) out = out.slice(9, -3);
  return out;
}

export function cleanText(value, limit = 0) {
  if (!value) return "";
  let s = String(value).replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  // RSS 설명에 &lt;a …&gt; 처럼 이스케이프된 태그가 풀려 나오면 한 번 더 걷어 낸다
  s = s.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ");
  s = decodeEntities(s).replace(/\u200b/g, " ").replace(/\u00a0/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (limit && s.length > limit) {
    s = s.slice(0, limit).replace(/[\s,·-]+$/g, "") + "…";
  }
  return s;
}

export function compactTime(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length < 12) return "";
  const y = digits.slice(0, 4), mo = digits.slice(4, 6), d = digits.slice(6, 8);
  const h = digits.slice(8, 10), mi = digits.slice(10, 12);
  const se = digits.length >= 14 ? digits.slice(12, 14) : "00";
  const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se) - KST_MS;
  if (!isFinite(ms)) return "";
  return isoFromMs(ms);
}

export function feedTime(raw) {
  raw = String(raw || "").trim();
  if (!raw) return "";
  let ms = Date.parse(raw);
  if (!isFinite(ms)) {
    // "2026-12-20 01:23:45" 같은 타임존 없는 형식은 UTC 로 본다 (원본 Python 과 같음)
    const m = raw.match(/^(\d{4})[-.](\d{2})[-.](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
    if (m) {
      ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || "0"));
    }
  }
  if (!isFinite(ms)) return "";
  return isoFromMs(ms);
}

export function ago(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!isFinite(ms)) return "";
  const diff = Math.floor((Date.now() - ms) / 1000);
  if (diff < 90) return "방금";
  if (diff < 3600) return Math.floor(diff / 60) + "분 전";
  if (diff < 86400) return Math.floor(diff / 3600) + "시간 전";
  if (diff < 86400 * 7) return Math.floor(diff / 86400) + "일 전";
  const d = new Date(ms + KST_MS);
  const p = (n) => (n < 10 ? "0" : "") + n;
  return p(d.getUTCMonth() + 1) + "/" + p(d.getUTCDate());
}

export function newsStamp(row) {
  const ms = Date.parse((row && row.at) || "");
  return isFinite(ms) ? ms / 1000 : 0;
}

export function titleSig(title) {
  return String(title || "").toLowerCase().replace(/[^0-9a-z가-힣]/g, "").slice(0, 44);
}

export function newsFreshCount(rows, days = 14) {
  const cutoff = Date.now() - days * 86400 * 1000;
  const seen = new Set();
  for (const row of rows) {
    const title = row.t || "";
    if (!title || !row.at) continue;
    const ms = Date.parse(row.at);
    if (!isFinite(ms) || ms < cutoff) continue;
    seen.add(titleSig(title));
  }
  return seen.size;
}

export function newsFinish(rows, keep = 8, freshDays = 45) {
  const seen = new Set();
  const uniq = [];
  for (const row of rows) {
    const title = row.t || "";
    if (!title) continue;
    const sig = titleSig(title);
    if (seen.has(sig)) continue;
    seen.add(sig);
    uniq.push({ t: title, p: row.p || "", at: row.at || "", s: row.s || "", u: row.u || "" });
  }
  uniq.sort((a, b) => newsStamp(b) - newsStamp(a));
  const cutoff = Date.now() - freshDays * 86400 * 1000;
  const fresh = uniq.filter((r) => r.at && Date.parse(r.at) >= cutoff);
  if (fresh.length >= 3) return fresh.slice(0, keep);
  return uniq.slice(0, keep);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 이름이나 태그(티커)가 제목·요약에 나온 기사만 — 3건 미만이면 원본 그대로
export function newsRelevant(rows, name, tag) {
  const low = String(name || "").toLowerCase();
  const t = String(tag || "").toLowerCase();
  const pat = t ? new RegExp("(?<![a-z0-9])" + escapeRegExp(t) + "(?![a-z0-9])") : null;
  const keep = [];
  for (const row of rows) {
    const text = ((row.t || "") + " " + (row.s || "")).toLowerCase();
    if (low && text.includes(low)) keep.push(row);
    else if (pat && pat.test(text)) keep.push(row);
  }
  return keep.length >= 3 ? keep : rows;
}

// RSS(XML) → [{t, p, at, s}] — Workers 에는 XML 파서가 없어 정규식으로 읽는다
export function parseRss(xml) {
  const rows = [];
  const items = String(xml || "").match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || [];
  const pick = (block, tag) => {
    const m = block.match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i"));
    return m ? stripCdata(m[1]) : "";
  };
  for (const block of items) {
    let title = cleanText(pick(block, "title"));
    if (!title) continue;
    let press = cleanText(pick(block, "News:Source") || pick(block, "source") || pick(block, "dc:creator") || "", 24);
    if (press && title.endsWith(" - " + press)) {
      title = title.slice(0, -(press.length + 3)).trim();
    }
    if (!press && title.includes(" - ")) {
      const pos = title.lastIndexOf(" - ");
      const head = title.slice(0, pos).trim();
      const tail = title.slice(pos + 3).trim();
      if (head) { title = head; press = cleanText(tail, 24); }
    }
    let desc = cleanText(pick(block, "description"), 200);
    if (desc && (desc.startsWith(title.slice(0, 18)) || title.startsWith(desc.slice(0, 18)))) desc = "";
    rows.push({ t: title, p: press, at: feedTime(pick(block, "pubDate")), s: desc,
                u: cleanText(pick(block, "link")) });
  }
  return rows;
}

export async function newsGoogle(query, english = false, timeoutMs = 3500) {
  const params = english
    ? new URLSearchParams({ q: query, hl: "en", gl: "US", ceid: "US:en" })
    : new URLSearchParams({ q: query, hl: "ko", gl: "KR", ceid: "KR:ko" });
  const xml = await fetchText("https://news.google.com/rss/search?" + params.toString(), { headers: NEWS_HEADERS }, timeoutMs);
  return parseRss(xml);
}

export async function newsBing(query, timeoutMs = 3500) {
  const params = new URLSearchParams({ q: query, format: "RSS", setlang: "ko", cc: "KR" });
  const xml = await fetchText("https://www.bing.com/news/search?" + params.toString(), { headers: NEWS_HEADERS }, timeoutMs);
  return parseRss(xml);
}

export async function newsRss(url, timeoutMs = 3500) {
  const xml = await fetchText(url, { headers: NEWS_HEADERS }, timeoutMs);
  return parseRss(xml);
}

// 국내 코인 전문 매체 RSS(블록미디어·코인텔레그래프 코리아).
// Google News RSS 는 Cloudflare 출구 IP 에서 막혀서, CF 에서 실제로 받아지는 코인 RSS 를 쓴다.
const COIN_NEWS_RE = /비트코인|이더리움|가상자산|가상화폐|암호화폐|알트코인|스테이블코인|디지털자산|블록체인|코인인사이트|코인베이스|업비트|빗썸|리플|솔라나|도지코인|테더/i;

export async function newsCryptoRss(name, tag, marketWide, timeoutMs = 3000) {
  const [bm, ct] = await Promise.all([
    newsRss("https://www.blockmedia.co.kr/feed", timeoutMs).catch(() => []),
    newsRss("https://kr.cointelegraph.com/rss", timeoutMs).catch(() => []),
  ]);
  for (const r of ct) { if (!r.p) r.p = "Cointelegraph"; }
  let rows = bm.concat(ct);
  if (!marketWide && (name || tag)) {
    const low = String(name || "").toLowerCase();
    const t = String(tag || "").toLowerCase();
    const pat = t ? new RegExp("(?<![a-z0-9])" + escapeRegExp(t) + "(?![a-z0-9])") : null;
    rows = rows.filter((row) => {
      const text = ((row.t || "") + " " + (row.s || "")).toLowerCase();
      return (low && text.includes(low)) || (pat && pat.test(text));
    });
  }
  return rows;
}

export async function newsYnaCrypto(timeoutMs = 3000) {
  const rows = await newsRss("https://www.yna.co.kr/rss/market.xml", timeoutMs).catch(() => []);
  return rows.filter((r) => COIN_NEWS_RE.test((r.t || "") + " " + (r.s || "")));
}

export function newsCacheKey(market, key) {
  return market + ":news:" + key;
}

export function queryParam(context, name) {
  try { return new URL(context.request.url).searchParams.get(name) || ""; } catch (e) { return ""; }
}

// ---------------------------------------------------------------------------
// 코인파프리카 /v1/tickers?quotes=USD (1.7MB) — JSON.parse 대신 가벼운 문자열 추출
// (Workers 무료 플랜 CPU 10ms 안에 들어오게: split 은 슬라이스라 0.6~3ms)
// 반환: {심볼: {c:시총USD, r:순위, u:달러가, n:이름}} (worst-rank 제외, 낮은 순위 우선)
// ---------------------------------------------------------------------------
export async function fetchPaprika(wantSymbols, timeoutMs = 5000) {
  const res = await fetchWithTimeout(
    "https://api.coinpaprika.com/v1/tickers?quotes=USD",
    { headers: { "User-Agent": UA, "Accept": "application/json" } },
    timeoutMs
  );
  if (!res.ok) throw new Error("HTTP " + res.status);
  const txt = await res.text();
  const want = wantSymbols instanceof Set ? wantSymbols : new Set(wantSymbols);
  const parts = txt.split('{"id":"');
  const out = {};
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    const m = /^[^"]*","name":"([^"]*)","symbol":"([^"]*)","rank":(\d+),/.exec(p);
    if (!m) continue;
    const sym = m[2].toUpperCase();
    if (!want.has(sym)) continue;
    const rank = Number(m[3]);
    if (!rank || rank > 6000) continue;
    const prev = out[sym];
    if (prev && prev.r <= rank) continue;
    const usdPos = p.indexOf('"USD":{');
    if (usdPos < 0) continue;
    const tail = p.slice(usdPos, usdPos + 1200);
    const pm = /"price":([-\d.eE]+)/.exec(tail);
    const cm = /"market_cap":([-\d.eE]+)/.exec(tail);
    if (!pm || !cm) continue;
    const price = Number(pm[1]), cap = Number(cm[1]);
    if (!isFinite(price) || !isFinite(cap)) continue;
    out[sym] = { c: cap, r: rank, u: price, n: m[1].replace(/\\"/g, '"') };
  }
  return Object.keys(out).length ? out : null;
}

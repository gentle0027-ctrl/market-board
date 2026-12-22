// 바이낸스 USDT 무기한 코인 전체 보드 — mini-apps/binance/app.py 를 Cloudflare Pages Functions 용으로 옮김
import {
  nowIso, num, roundTo, grade, edgeMemo, memGet, memSet,
  fetchJson, fetchPaprika, postTv, JSON_HEADERS_FETCH,
  newsFinish, newsFreshCount, newsRelevant, newsGoogle, newsBing,
  newsCryptoRss, newsYnaCrypto, ago, queryParam,
} from "./common.js";
import { SECTORS, COIN_META, TRADFI } from "./data/binance.js";

export const SCHEMA = 2;
export const NEWS_SCHEMA = 1;
const SCHEMA_VERSION = "cloudflare-2026-12-20.1";

const TV_URL = "https://scanner.tradingview.com/crypto/scan";
const TV_COLS = ["close", "change", "volume", "high", "low",
  "Recommend.All", "Recommend.MA", "Recommend.Other", "RSI", "description"];
const TV_PAGE = 1500;
const SCAN_TTL = 20;
const CG_TTL = 1800;
const UPBIT_TTL = 60;
const FX_TTL = 3600;
const KIMP_MIN = -30.0;
const KIMP_MAX = 50.0;
const TV_CHUNK = 400;
const SNAPSHOT_TTL = 120;
const NEWS_TTL = 90;
const LOAD_LIMIT = 58000;
const CG_CHUNK = 250;

const CG_IDS = (() => {
  const seen = new Set();
  const out = [];
  for (const v of Object.values(COIN_META)) {
    const cid = v[2] || "";
    if (cid && !seen.has(cid)) { seen.add(cid); out.push(cid); }
  }
  return out;
})();

// ---------------------------------------------------------------------------
// 트레이딩뷰 스캐너 — 바이낸스 전체(거래대금 순) → USDT.P 무기한 코인만
// ---------------------------------------------------------------------------
async function fetchScanAll() {
  const rows = {};
  let start = 0;
  let total = null;
  while (start < 6000 && (total === null || start < total)) {
    const body = {
      filter: [{ left: "exchange", operation: "equal", right: "BINANCE" }],
      columns: TV_COLS,
      sort: { sortBy: "volume", sortOrder: "desc" },
      range: [start, start + TV_PAGE],
    };
    let j;
    try {
      j = await postTv(TV_URL, body, 6000);
    } catch (e) {
      break;
    }
    if (total === null) total = num(j && j.totalCount) || 0;
    const data = (j && j.data) || [];
    if (!data.length) break;
    for (const item of data) {
      const sym = (item && item.s) || "";
      if (!sym.startsWith("BINANCE:") || !sym.endsWith("USDT.P")) continue;
      const base = sym.slice(8, -6);
      if (TRADFI.has(base)) continue;
      const vals = Array.isArray(item.d) ? item.d : [];
      if (!vals.length) continue;
      const d = (i) => (i < vals.length ? vals[i] : null);
      const a = num(d(5));
      rows[base] = {
        c: num(d(0)), g: num(d(1)), v: num(d(2)), h: num(d(3)), l: num(d(4)),
        a: a === null ? null : roundTo(a, 2),
        m: d(6) === null || d(6) === undefined ? null : roundTo(Number(d(6)), 2),
        o: d(7) === null || d(7) === undefined ? null : roundTo(Number(d(7)), 2),
        r: d(8) === null || d(8) === undefined ? null : roundTo(Number(d(8)), 1),
        k: grade(a),
        d: String(d(9) || "").split(" / ")[0].trim(),
      };
    }
    start += data.length;
    if (data.length < TV_PAGE) break;
  }
  if (!Object.keys(rows).length) return null;
  return { rows, at: nowIso(), ts: Math.floor(Date.now() / 1000) };
}

export async function tvScanAll(force = false) {
  if (force) {
    const v = await fetchScanAll().catch(() => null);
    if (v) { memSet("bn:scan", v, SCAN_TTL); return v; }
    const prev = memGet("bn:scan");
    return prev || { rows: {}, at: null, ts: null };
  }
  const hit = memGet("bn:scan");
  if (hit) return hit;
  const v = await edgeMemo("bn:scan:v1", SCAN_TTL, fetchScanAll);
  return v || memGet("bn:scan") || { rows: {}, at: null, ts: null };
}

// ---------------------------------------------------------------------------
// 코인게코 시총·순위 (ids 2콜, 30분 캐시)
// ---------------------------------------------------------------------------
async function fetchCgCaps() {
  const chunks = [];
  for (let i = 0; i < CG_IDS.length; i += CG_CHUNK) chunks.push(CG_IDS.slice(i, i + CG_CHUNK));
  const results = await Promise.all(chunks.map((chunk) => {
    const params = new URLSearchParams({
      vs_currency: "usd", ids: chunk.join(","), per_page: String(CG_CHUNK), page: "1",
    });
    return fetchJson("https://api.coingecko.com/api/v3/coins/markets?" + params.toString(), { headers: JSON_HEADERS_FETCH }, 4500).catch(() => null);
  }));
  const data = {};
  for (const rows of results) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const cid = row && row.id;
      const cap = num(row && row.market_cap);
      const rank = num(row && row.market_cap_rank);
      if (cid && cap) data[cid] = [cap, rank ? Math.trunc(rank) : 0];
    }
  }
  return Object.keys(data).length ? data : null;
}

async function cgCaps(force = false) {
  if (force) {
    const v = await fetchCgCaps().catch(() => null);
    if (v) { memSet("bn:cg", v, CG_TTL); return v; }
    return memGet("bn:cg") || {};
  }
  const v = await edgeMemo("bn:cg:v2", CG_TTL, fetchCgCaps);
  return v || memGet("bn:cg") || {};
}

// 코인게코가 막혔을 때(429) 종목 심볼(1000 배수 보정) 기준으로 코인파프리카 시총·순위 사용
const BN_TICKS = (() => {
  const out = new Set();
  for (const base of Object.keys(COIN_META)) out.add(tickScale(base)[0]);
  return out;
})();

async function papCaps() {
  const v = await edgeMemo("bn:pap:v1", 1800, async () => {
    const got = await fetchPaprika(BN_TICKS).catch(() => null);
    if (!got) return null;
    const out = {};
    for (const t of BN_TICKS) if (got[t]) out[t] = { c: got[t].c, r: got[t].r };
    return Object.keys(out).length ? out : null;
  });
  return v || memGet("bn:pap") || {};
}

function capFor(base, cgid, caps, pap) {
  if (cgid && caps[cgid]) return caps[cgid];
  if (pap) {
    const p = pap[tickScale(base)[0]];
    if (p && p.c) return [p.c, p.r];
  }
  return null;
}

// ---------------------------------------------------------------------------
// 환율 (Yahoo KRW=X → 업비트 KRW-USDT)
// ---------------------------------------------------------------------------
async function fetchFx() {
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      const j = await fetchJson(
        "https://" + host + "/v8/finance/chart/KRW=X?interval=1d&range=1d",
        { headers: JSON_HEADERS_FETCH }, 2500
      );
      const rate = num(((((j || {}).chart || {}).result || [{}])[0] || {}).meta?.regularMarketPrice);
      if (rate) return { rate };
    } catch (e) {}
  }
  try {
    const j = await fetchJson("https://api.upbit.com/v1/ticker?markets=KRW-USDT", { headers: JSON_HEADERS_FETCH }, 2000);
    const rate = Array.isArray(j) && j[0] ? num(j[0].trade_price) : null;
    if (rate) return { rate };
  } catch (e) {}
  return null;
}

async function fxUsdkrw(force = false) {
  if (force) {
    const v = await fetchFx().catch(() => null);
    if (v) { memSet("bn:fx", v, FX_TTL); return v.rate; }
    return (memGet("bn:fx") || {}).rate ?? null;
  }
  const v = await edgeMemo("bn:fx:v1", FX_TTL, fetchFx);
  if (v && v.rate) return v.rate;
  const prev = memGet("bn:fx");
  return prev ? prev.rate : null;
}

// ---------------------------------------------------------------------------
// 업비트 KRW 가격 (김프 계산용)
// ---------------------------------------------------------------------------
async function fetchUpbitKrw(ticks) {
  const syms = ticks.filter(Boolean).map((t) => "UPBIT:" + t + "KRW");
  if (!syms.length) return null;
  const chunks = [];
  for (let i = 0; i < syms.length; i += TV_CHUNK) chunks.push(syms.slice(i, i + TV_CHUNK));
  const results = await Promise.all(chunks.map((tickers) =>
    postTv(TV_URL, { symbols: { tickers, query: { types: [] } }, columns: ["close"] }, 4500).catch(() => null)
  ));
  const out = {};
  for (const j of results) {
    for (const row of (j && j.data) || []) {
      const sym = row.s || "";
      const vals = row.d || [];
      if (sym.startsWith("UPBIT:") && sym.endsWith("KRW") && vals.length) {
        const price = num(vals[0]);
        if (price) out[sym.slice(6, -3)] = price;
      }
    }
  }
  return Object.keys(out).length ? out : null;
}

async function upbitKrwMap(ticks, force = false) {
  if (force) {
    const v = await fetchUpbitKrw(ticks).catch(() => null);
    if (v) { memSet("bn:upkrw", v, UPBIT_TTL); return v; }
    return memGet("bn:upkrw") || {};
  }
  const v = await edgeMemo("bn:upkrw:v1", UPBIT_TTL, () => fetchUpbitKrw(ticks));
  return v || memGet("bn:upkrw") || {};
}

export function tickScale(base) {
  const m = /^(1000000|1000)(.+)$/.exec(base);
  if (m) return [m[2], m[1] === "1000000" ? 1000000.0 : 1000.0];
  return [base, 1.0];
}

export function kimpPct(krw, bnUsdt, usdkrw) {
  if (!krw || !bnUsdt || !usdkrw || bnUsdt <= 0 || usdkrw <= 0) return null;
  const k = (krw / (bnUsdt * usdkrw) - 1.0) * 100.0;
  if (!(k > KIMP_MIN && k < KIMP_MAX)) return null;
  return roundTo(k, 2);
}

async function kimpMapFor(rows, force = false) {
  const tickSet = new Set();
  for (const b of Object.keys(rows)) tickSet.add(tickScale(b)[0]);
  const ticks = Array.from(tickSet).sort();
  const [upmap, fx] = await Promise.all([
    ticks.length ? upbitKrwMap(ticks, force) : Promise.resolve({}),
    fxUsdkrw(false),
  ]);
  const out = {};
  for (const base of Object.keys(rows)) {
    const close = num((rows[base] || {}).c);
    if (close === null || !fx) { out[base] = null; continue; }
    const [tick, sc] = tickScale(base);
    out[base] = kimpPct(upmap[tick], close / sc, fx);
  }
  return [out, fx ? roundTo(fx, 2) : null];
}

// ---------------------------------------------------------------------------
// 보드 조립
// ---------------------------------------------------------------------------
function sig(v, digits = 10) {
  const f = num(v);
  if (f === null) return null;
  return Number(f.toPrecision(digits));
}

export function coinMeta(base, desc = "") {
  const m = COIN_META[base];
  if (m) return [m[0], m[1], m[2] || "", m[3] || ""];
  return [String(desc || "").trim() || base, 7, "", ""];
}

function quoteArr(row, scale, cap, kp) {
  const close = num(row.c);
  if (close === null) return null;
  const price = close / scale;
  const hi = num(row.h);
  const lo = num(row.l);
  const vol = num(row.v);
  const turn = vol !== null ? vol * close : 0;
  const hip = hi ? roundTo((hi / close - 1.0) * 100.0, 2) : null;
  const lop = lo ? roundTo((lo / close - 1.0) * 100.0, 2) : null;
  const g = row.g;
  return [
    sig(price),
    g === null || g === undefined ? null : roundTo(g, 2),
    hip, lop,
    Math.round(turn),
    cap ? Math.round(cap[0]) : 0,
    cap ? Math.round(cap[1]) : 0,
    row.a === undefined ? null : row.a,
    row.r === undefined ? null : row.r,
    row.k === undefined ? null : row.k,
    0,
    kp === undefined ? null : kp,
  ];
}

function rankedKeys(rows) {
  return Object.keys(rows).sort((a, b) => {
    const va = (rows[a].v || 0) * (rows[a].c || 0);
    const vb = (rows[b].v || 0) * (rows[b].c || 0);
    return vb - va;
  });
}

export async function board(force = false) {
  const scan = await tvScanAll(force);
  const rows = scan.rows || {};
  if (!Object.keys(rows).length) return null;
  const [caps, kimpRes] = await Promise.all([
    cgCaps(force),
    kimpMapFor(rows, force),
  ]);
  const pap = Object.keys(caps).length ? {} : await papCaps();
  const [kpm, usdkrw] = kimpRes;
  const at = nowIso();
  const ranked = rankedKeys(rows);
  const u = [];
  const q = {};
  for (const base of ranked) {
    const row = rows[base];
    const [name, sec, cgid, pick] = coinMeta(base, row.d);
    const item = [base + "USDT.P", name, sec];
    if (pick) item.push(pick);
    u.push(item);
    const [, sc] = tickScale(base);
    const cap = capFor(base, cgid, caps, pap);
    const arr = quoteArr(row, sc, cap, kpm[base]);
    if (arr) q[base + "USDT.P"] = arr;
  }
  return {
    schema: SCHEMA, at, tv_at: scan.at, s: SECTORS,
    u, q, n: u.length,
    full: Object.keys(q).length >= u.length ? 1 : 0,
    usdkrw,
  };
}

export async function slicePayload(keys) {
  const scan = await tvScanAll(false);
  const rows = scan.rows || {};
  if (!Object.keys(rows).length) return null;
  const [caps, kimpRes] = await Promise.all([
    cgCaps(false),
    kimpMapFor(rows, false),
  ]);
  const pap = Object.keys(caps).length ? {} : await papCaps();
  const [kpm, usdkrw] = kimpRes;
  const q = {};
  for (const raw of keys) {
    const key = String(raw || "").trim().toUpperCase();
    if (!key) continue;
    const base = key.endsWith("USDT.P") ? key.slice(0, -6) : key;
    if (TRADFI.has(base)) continue;
    const k = base + "USDT.P";
    const row = rows[base];
    if (!row) continue;
    const [, , cgid] = coinMeta(base, row.d);
    const [, sc] = tickScale(base);
    const arr = quoteArr(row, sc, capFor(base, cgid, caps, pap), kpm[base]);
    if (arr) q[k] = arr;
  }
  return { schema: SCHEMA, at: nowIso(), q, usdkrw };
}

function payloadSize(payload) {
  const s = JSON.stringify(payload);
  try { return new TextEncoder().encode(s).length; } catch (e) { return s.length * 3; }
}

function fitLoad(payload, limit = LOAD_LIMIT) {
  while (payload.q && Object.keys(payload.q).length && payloadSize(payload) > limit) {
    const ks = Object.keys(payload.q).slice(-24);
    for (const k of ks) delete payload.q[k];
  }
  payload.full = Object.keys(payload.q || {}).length >= (payload.n || 0) ? 1 : 0;
  return payload;
}

export async function handleLoad() {
  const hit = memGet("bn:snap");
  if (hit) return hit;
  const snap = await board(false);
  if (!snap) return null;
  fitLoad(snap);
  memSet("bn:snap", snap, SNAPSHOT_TTL);
  return snap;
}

export function parseKeyList(context) {
  const raw = queryParam(context, "keys");
  return raw ? raw.split(",").filter((k) => k.trim()) : [];
}

export async function handlePrices(context) {
  const force = ["1", "true", "yes"].includes(queryParam(context, "force"));
  const keys = parseKeyList(context);
  if (keys.length) return slicePayload(keys);
  return board(force);
}

export async function handleRefresh(context) {
  const keys = parseKeyList(context);
  if (keys.length) return slicePayload(keys);
  const payload = await board(true);
  if (payload && payload.u && payload.u.length) {
    const snap = JSON.parse(JSON.stringify(payload));
    memSet("bn:snap", fitLoad(snap), SNAPSHOT_TTL);
  }
  return payload;
}

export async function handleCoins(context) {
  const scan = await tvScanAll(false);
  const rows = scan.rows || {};
  if (!Object.keys(rows).length) return null;
  let ranked = rankedKeys(rows);
  const text = queryParam(context, "q").trim().replace(/ /g, "").toUpperCase();
  if (text) {
    ranked = ranked.filter((b) => {
      const [nm] = coinMeta(b, (rows[b] || {}).d);
      return b.toUpperCase().includes(text) || nm.replace(/ /g, "").toUpperCase().includes(text);
    });
  }
  const offset = Math.max(0, parseInt(queryParam(context, "offset"), 10) || 0);
  let limit = parseInt(queryParam(context, "limit"), 10) || 100;
  limit = Math.max(1, Math.min(200, limit));
  const sel = ranked.slice(offset, offset + limit);
  const [caps, kimpRes] = await Promise.all([cgCaps(false), kimpMapFor(rows, false)]);
  const pap = Object.keys(caps).length ? {} : await papCaps();
  const [kpm, usdkrw] = kimpRes;
  const u = [];
  const q = {};
  for (const base of sel) {
    const row = rows[base] || {};
    const [name, sec, cgid, pick] = coinMeta(base, row.d);
    const item = [base + "USDT.P", name, sec];
    if (pick) item.push(pick);
    u.push(item);
    const [, sc] = tickScale(base);
    const arr = quoteArr(row, sc, capFor(base, cgid, caps, pap), kpm[base]);
    if (arr) q[base + "USDT.P"] = arr;
  }
  return {
    schema: SCHEMA, at: nowIso(), s: SECTORS, u, q,
    offset, total: ranked.length, usdkrw,
  };
}

// ---------------------------------------------------------------------------
// 종목별 HOT 뉴스
// ---------------------------------------------------------------------------
function newsTarget(context) {
  let raw = queryParam(context, "key").trim().toUpperCase();
  if (!raw) return { base: "MARKET", key: "MARKET", tick: "시장", name: "가상화폐" };  // 시장 전체 최근 뉴스
  let base = raw.endsWith("USDT.P") ? raw.slice(0, -6) : raw;
  if (base.endsWith("USDT") && COIN_META[base.slice(0, -4)]) base = base.slice(0, -4);
  if (!/^[A-Z0-9]{1,24}$/.test(base)) return null;
  const [tick] = tickScale(base);
  const m = COIN_META[base];
  const name = m ? m[0] : base;
  return { base, key: base + "USDT.P", tick, name };
}

async function newsFetch(entry) {
  const name = entry.name, tag = entry.tick;
  const marketWide = entry.key === "MARKET";
  let rows = [];
  let src = "";
  const primary = name.toLowerCase().includes(tag.toLowerCase()) ? name : name + " " + tag;
  try {
    if (marketWide) {
      // '가상화폐 시장' 같은 넓은 질의는 Bing 이 며칠 전 기사만 준다 → '비트코인'·'코인' 질의로
      const [b1, b2] = await Promise.all([
        newsBing("비트코인", 3500).catch(() => []),
        newsBing("코인", 3500).catch(() => []),
      ]);
      rows = b1.concat(b2);
      if (rows.length) src = "bing";
    } else {
      rows = await newsBing(primary, 3500);
      src = "bing";
    }
  } catch (e) { rows = []; }
  if (!marketWide) rows = newsRelevant(rows, name, tag);
  // 국내 코인 매체 RSS + 연합뉴스 마켓 코인 기사 — 더 최신 기사를 합친다
  try {
    const extraRss = (await newsCryptoRss(name, marketWide ? "" : tag, marketWide, 3000)).concat(
      marketWide ? await newsYnaCrypto(3000) : []
    );
    if (extraRss.length) {
      rows = rows.concat(extraRss);
      src = src ? src + "+rss" : "rss";
    }
  } catch (e) {}
  if (newsFreshCount(rows) < 4) {
    try {
      const g = await newsGoogle(marketWide ? "비트코인 코인" : name + " " + tag + " 코인", false, 3500);
      if (g.length) {
        rows = rows.concat(g);
        src = (src + "+google").replace(/^\+/, "");
      }
    } catch (e) {}
  }
  if (newsFinish(rows).length < 3 || newsFreshCount(rows) < 4) {
    try {
      const g = await newsGoogle(marketWide ? "가상화폐" : name + " 코인", false, 3500);
      if (g.length) {
        rows = rows.concat(g);
        src = (src + "+google").replace(/^\+/, "");
      }
    } catch (e) {}
  }
  return { items: newsFinish(rows), src: src || "none" };
}

export async function handleNews(context) {
  const target = newsTarget(context);
  if (!target) return { schema: NEWS_SCHEMA, items: [], error: "종목을 찾지 못했어요" };
  const ckey = "binance:news:" + target.key;
  const cached = memGet(ckey);
  if (cached && Date.now() - cached.t < NEWS_TTL * 1000) {
    return { ...cached.v, cached: true, stale: false, age: Math.floor((Date.now() - cached.t) / 1000) };
  }
  const started = Date.now();
  try {
    const { items, src } = await newsFetch(target);
    const first = items[0] ? items[0].at : "";
    const payload = {
      schema: NEWS_SCHEMA, key: target.key, name: target.name, tick: target.tick, src,
      at: nowIso(), latest: first, latest_ago: ago(first),
      ms: Date.now() - started, cached: false, stale: false, age: 0,
      items, error: items.length ? null : "지금은 새 기사가 없어요",
    };
    memSet(ckey, { t: Date.now(), v: payload }, NEWS_TTL);
    return payload;
  } catch (e) {
    if (cached) {
      return { ...cached.v, cached: true, stale: true, age: Math.floor((Date.now() - cached.t) / 1000), error: "뉴스를 불러오지 못했어요" };
    }
    return { schema: NEWS_SCHEMA, items: [], error: "뉴스를 불러오지 못했어요", detail: String(e && e.message || e).slice(0, 120) };
  }
}

export async function handleHealth() {
  const scan = await tvScanAll(false);
  return {
    ok: true, version: SCHEMA_VERSION, schema: SCHEMA,
    universe: Object.keys(scan.rows || {}).length, meta: Object.keys(COIN_META).length,
    tradfi: TRADFI.size, sectors: SECTORS,
  };
}

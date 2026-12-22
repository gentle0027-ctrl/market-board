// 업비트 원화 마켓 전체 보드 — mini-apps/upbit/app.py 를 Cloudflare Pages Functions 용으로 옮김
import {
  nowIso, isoFromSec, num, roundTo, grade, edgeMemo, memGet, memSet,
  fetchJson, fetchPaprika, postTv, JSON_HEADERS_FETCH,
  newsFinish, newsFreshCount, newsRelevant,
  newsGoogle, newsBing, newsCryptoRss, newsYnaCrypto, ago, queryParam,
} from "./common.js";
import { SECTORS, BASE_UNIVERSE, NEW_SECTORS } from "./data/upbit.js";

export const SCHEMA = 2;
export const NEWS_SCHEMA = 1;
const SCHEMA_VERSION = "cloudflare-2026-12-20.1";

const LIVE_TTL = 8;
const TV_TTL = 240;
const CG_TTL = 900;
const KEY_TTL = 6 * 3600;
const FX_TTL = 3600;
const NEWS_TTL = 90;
const SNAPSHOT_TTL = 300;
const LOAD_LIMIT = 60000;
const TV_CHUNK = 400;
const KIMP_MIN = -30.0;
const KIMP_MAX = 50.0;
const TV_URL = "https://scanner.tradingview.com/crypto/scan";
const TV_COLS = ["Recommend.All", "Recommend.MA", "Recommend.Other", "RSI", "close", "change"];

const SECTOR_IDX = {};
SECTORS.forEach((s, i) => { SECTOR_IDX[s] = i; });
const DEFAULT_SECTOR = "기타";
const BASE_MAP = {};
for (const e of BASE_UNIVERSE) BASE_MAP[e.key] = e;

// ---------------------------------------------------------------------------
// 업비트 마켓 목록 · 시세
// ---------------------------------------------------------------------------
async function fetchMarkets() {
  const j = await fetchJson("https://api.upbit.com/v1/market/all?isDetails=true", { headers: JSON_HEADERS_FETCH }, 4000);
  const rows = [];
  if (Array.isArray(j)) {
    for (const m of j) {
      if (m && typeof m === "object" && String(m.market || "").startsWith("KRW-")) {
        rows.push({ m: m.market, k: m.korean_name || "", e: m.english_name || "" });
      }
    }
  }
  return rows.length ? rows : null;
}

export async function upbitMarkets(force = false) {
  if (force) {
    const v = await fetchMarkets().catch(() => null);
    if (v) { memSet("upbit:markets", v, KEY_TTL); return v; }
  }
  const v = await edgeMemo("upbit:markets:v1", KEY_TTL, fetchMarkets);
  return v || memGet("upbit:markets") || [];
}

function tickerRowsFrom(j) {
  const out = {};
  if (Array.isArray(j)) {
    for (const row of j) {
      const mk = row && row.market;
      const price = num(row && row.trade_price);
      if (!mk || price === null) continue;
      out[mk] = {
        price,
        chg: roundTo((num(row.signed_change_rate) || 0) * 100, 2),
        turn: num(row.acc_trade_price_24h),
        high: num(row.high_price),
        low: num(row.low_price),
        vol: num(row.acc_trade_volume_24h),
      };
    }
  }
  return out;
}

async function fetchTickers(markets) {
  const list = markets.map((m) => m.m).join(",");
  const j = await fetchJson("https://api.upbit.com/v1/ticker?markets=" + encodeURIComponent(list), { headers: JSON_HEADERS_FETCH }, 4000);
  const rows = tickerRowsFrom(j);
  return Object.keys(rows).length ? rows : null;
}

async function upbitTickers(force = false) {
  if (!force) {
    const hit = memGet("upbit:tick");
    if (hit) return hit;
  }
  const markets = await upbitMarkets();
  let rows = null;
  if (markets.length) {
    rows = await fetchTickers(markets).catch(() => null);
  }
  if (rows) {
    const v = { rows, at: Date.now() };
    memSet("upbit:tick", v, LIVE_TTL);
    return v;
  }
  const prev = memGet("upbit:tick");
  if (prev) return { rows: prev.rows, at: prev.at, stale: true };
  return { rows: {}, at: null, stale: true };
}

// ---------------------------------------------------------------------------
// 트레이딩뷰 스캐너 — UPBIT 원화(테크니컬즈·RSI) + BINANCE USDT(글로벌 가격)
// ---------------------------------------------------------------------------
function parseTvRows(data, out) {
  if (!Array.isArray(data)) return out;
  for (const row of data) {
    const sym = row && row.s;
    if (!sym) continue;
    const vals = Array.isArray(row.d) ? row.d : [];
    if (!vals.length) continue;
    const pad = (i) => (i < vals.length ? vals[i] : null);
    const a = pad(0);
    const rsi = pad(3);
    out[sym] = {
      a: a === null || a === undefined ? null : roundTo(Number(a), 2),
      r: rsi === null || rsi === undefined ? null : roundTo(Number(rsi), 1),
      k: grade(a),
      close: num(pad(4)),
    };
  }
  return out;
}

async function tvPostChunk(symbols) {
  const body = { symbols: { tickers: symbols, query: { types: [] } }, columns: TV_COLS };
  const j = await postTv(TV_URL, body, 4500);
  return (j && j.data) || [];
}

async function fetchTvScan(keys) {
  const syms = [];
  for (const k of keys) {
    syms.push("UPBIT:" + k + "KRW");
    syms.push("BINANCE:" + k + "USDT");
    syms.push("BINANCE:" + k + "USDT.P");
  }
  const chunks = [];
  for (let i = 0; i < syms.length; i += TV_CHUNK) chunks.push(syms.slice(i, i + TV_CHUNK));
  const out = {};
  const results = await Promise.all(chunks.map((c) => tvPostChunk(c).catch(() => [])));
  for (const data of results) parseTvRows(data, out);

  const hasBn = (k) => {
    for (const pre of ["", "1000", "1000000"]) {
      for (const suf of ["USDT.P", "USDT"]) {
        const v = out["BINANCE:" + pre + k + suf];
        if (v && v.close) return true;
      }
    }
    return false;
  };
  const missing = keys.filter((k) => !hasBn(k));
  if (missing.length) {
    const alt = [];
    for (const k of missing) {
      for (const pre of ["1000", "1000000"]) {
        alt.push("BINANCE:" + pre + k + "USDT.P");
        alt.push("BINANCE:" + pre + k + "USDT");
      }
    }
    const altChunks = [];
    for (let i = 0; i < alt.length; i += TV_CHUNK) altChunks.push(alt.slice(i, i + TV_CHUNK));
    const altResults = await Promise.all(altChunks.map((c) => tvPostChunk(c).catch(() => [])));
    for (const data of altResults) parseTvRows(data, out);
  }
  return Object.keys(out).length ? out : null;
}

async function tvScan(keys, force = false) {
  if (!keys.length) return {};
  if (force) {
    const v = await fetchTvScan(keys).catch(() => null);
    if (v) { memSet("upbit:tv2", v, TV_TTL); return v; }
    const prev = memGet("upbit:tv2");
    return prev || {};
  }
  const v = await edgeMemo("upbit:tv2", TV_TTL, () => fetchTvScan(keys));
  return v || memGet("upbit:tv2") || {};
}

export function bnPrice(tv, base) {
  for (const [pre, mult] of [["", 1], ["1000", 1000], ["1000000", 1000000]]) {
    for (const suf of ["USDT.P", "USDT"]) {
      const v = tv["BINANCE:" + pre + base + suf];
      if (v && v.close) return v.close / mult;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 코인게코 시가총액 (상위 1000 = 4콜)
// ---------------------------------------------------------------------------
async function fetchCgCaps() {
  const cgUrl = (page) => "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=" + page;
  // 1페이지가 429(레이트리밋)면 바로 포기하고 코인파프리카 대체로 넘어간다
  const first = await fetchJson(cgUrl(1), { headers: JSON_HEADERS_FETCH }, 4000).catch(() => null);
  if (!Array.isArray(first) || !first.length) return null;
  const rest = await Promise.all([2, 3, 4].map((page) =>
    fetchJson(cgUrl(page), { headers: JSON_HEADERS_FETCH }, 4000).catch(() => null)
  ));
  const results = [first, ...rest];
  const out = {};
  for (const j of results) {
    if (!Array.isArray(j)) continue;
    for (const row of j) {
      const sym = String((row && row.symbol) || "").toUpperCase();
      const rank = num(row && row.market_cap_rank);
      if (!sym || !rank) continue;
      const prev = out[sym];
      if (prev && prev.r && prev.r <= rank) continue;
      out[sym] = { c: num(row.market_cap), r: Math.trunc(rank), u: num(row.current_price) };
    }
  }
  return Object.keys(out).length >= 200 ? out : null;
}

async function cgCaps(force = false) {
  if (force) {
    const v = await fetchCgCaps().catch(() => null);
    if (v) { memSet("upbit:cg", v, CG_TTL); return v; }
    return memGet("upbit:cg") || {};
  }
  const v = await edgeMemo("upbit:cg:v1", CG_TTL, fetchCgCaps);
  if (v) return v;
  // 1~3페이지가 비어 실패했더라도 부분 결과가 있으면 그대로 쓴다
  return memGet("upbit:cg") || {};
}

function nameMatch(upName, papName) {
  const a = String(upName || "").toLowerCase().replace(/[^0-9a-z]/g, "");
  const b = String(papName || "").toLowerCase().replace(/[^0-9a-z]/g, "");
  if (!a || !b) return true;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const ta = new Set(String(upName || "").toLowerCase().match(/[0-9a-z]+/g) || []);
  const tb = new Set(String(papName || "").toLowerCase().match(/[0-9a-z]+/g) || []);
  for (const t of ta) if (tb.has(t)) return true;
  return false;
}

// 코인게코가 막혔(429) 때 코인파프리카로 시총·순위 보강 (30분 캐시)
async function papCaps(keys) {
  const v = await edgeMemo("upbit:pap:v1", 1800, async () => {
    const got = await fetchPaprika(new Set(keys)).catch(() => null);
    if (!got) return null;
    const out = {};
    for (const k of keys) {
      if (got[k]) out[k] = { c: got[k].c, r: got[k].r, u: got[k].u, n: got[k].n };
    }
    return Object.keys(out).length ? out : null;
  });
  return v || memGet("upbit:pap") || {};
}

// ---------------------------------------------------------------------------
// 환율 USD/KRW (Yahoo KRW=X → 업비트 KRW-USDT 대체)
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
    if (v) { memSet("upbit:fx", v, FX_TTL); return v.rate; }
    return (memGet("upbit:fx") || {}).rate ?? null;
  }
  const v = await edgeMemo("upbit:fx:v1", FX_TTL, fetchFx);
  if (v && v.rate) return v.rate;
  const prev = memGet("upbit:fx");
  return prev ? prev.rate : null;
}

// ---------------------------------------------------------------------------
// 시세 조립
// ---------------------------------------------------------------------------
export async function buildQuotes(force = false) {
  const markets = await upbitMarkets();
  const keys = markets.map((m) => m.m.slice(4));
  const [tick, tv, cg, fx] = await Promise.all([
    upbitTickers(force),
    tvScan(keys, force),
    cgCaps(false),
    fxUsdkrw(false),
  ]);
  // 코인게코가 비면(429 등) 코인파프리카로 시총·순위를 보강한다
  const pap = Object.keys(cg).length < 200 ? await papCaps(keys) : {};
  const rows = tick.rows || {};
  const byBase = {};
  for (const mk of Object.keys(rows)) {
    if (mk.startsWith("KRW-")) byBase[mk.slice(4)] = rows[mk];
  }
  const ordered = markets.slice().sort((a, b) => {
    const ta = (byBase[a.m.slice(4)] || {}).turn || 0;
    const tb = (byBase[b.m.slice(4)] || {}).turn || 0;
    return tb - ta;
  });
  const staleFlag = tick.stale || (tick.at && Date.now() - tick.at > 300000) ? 1 : 0;

  const universe = [];
  const why = {};
  const quotes = {};
  for (const m of ordered) {
    const base = m.m.slice(4);
    const bm = BASE_MAP[base];
    let name, sector, whyTxt;
    if (bm) {
      name = bm.name; sector = bm.sector; whyTxt = bm.why;
    } else {
      name = m.k || base;
      sector = NEW_SECTORS[base] || DEFAULT_SECTOR;
      whyTxt = "";
    }
    if (whyTxt) why[base] = whyTxt;
    const secIdx = SECTOR_IDX[sector] !== undefined ? SECTOR_IDX[sector] : SECTOR_IDX[DEFAULT_SECTOR];
    universe.push([base, name, secIdx, whyTxt ? 1 : 0]);
    const u = byBase[base];
    if (!u || u.price === null || u.price === undefined) continue;
    const t = tv["UPBIT:" + base + "KRW"] || {};
    const rec = t.a !== undefined ? t.a : null;
    const rsi = t.r !== undefined ? t.r : null;
    let g = cg[base] || null;
    if (!g) {
      const p = pap[base];
      if (p && nameMatch(m.e || "", p.n || "")) g = p;
    }
    const mcap = g && g.c ? Math.round(g.c) : null;
    const crank = g ? g.r : null;
    const bn = bnPrice(tv, base);
    let kimp = null, ksrc = -1;
    if (u.price && fx) {
      if (bn) { kimp = (u.price / (bn * fx) - 1.0) * 100.0; ksrc = 0; }
      else if (g && g.u) { kimp = (u.price / (g.u * fx) - 1.0) * 100.0; ksrc = 1; }
    }
    if (kimp !== null && !(kimp > KIMP_MIN && kimp < KIMP_MAX)) { kimp = null; ksrc = -1; }
    if (kimp !== null) kimp = roundTo(kimp, 2);
    let vol = u.vol;
    if (vol !== null && vol !== undefined) vol = Math.abs(vol) < 1000 ? roundTo(vol, 4) : Math.round(vol);
    const turn = u.turn !== null && u.turn !== undefined ? Math.round(u.turn) : null;
    quotes[base] = [
      u.price, u.chg === undefined ? null : u.chg, u.high === undefined ? null : u.high,
      u.low === undefined ? null : u.low, vol === undefined ? null : vol, turn,
      mcap, crank, rec, rsi, t.k === undefined ? null : t.k, kimp, ksrc, staleFlag,
    ];
  }

  const chgs = Object.values(quotes).map((a) => a[1]).filter((v) => v !== null);
  const kimps = Object.values(quotes).map((a) => a[11]).filter((v) => v !== null);
  const summary = {
    live: Object.keys(quotes).length,
    up: chgs.filter((c) => c > 0).length,
    down: chgs.filter((c) => c < 0).length,
    flat: chgs.filter((c) => c === 0).length,
    avg: chgs.length ? roundTo(chgs.reduce((a, b) => a + b, 0) / chgs.length, 2) : null,
    kimp: kimps.length ? roundTo(kimps.reduce((a, b) => a + b, 0) / kimps.length, 2) : null,
    best: chgs.length ? roundTo(Math.max(...chgs), 2) : null,
    worst: chgs.length ? roundTo(Math.min(...chgs), 2) : null,
  };

  return {
    schema: SCHEMA,
    at: nowIso(),
    up_at: isoFromSec((tick.at || Date.now()) / 1000),
    tv_at: nowIso(),
    fx: { USDKRW: fx ? roundTo(fx, 2) : null },
    usdkrw: fx ? roundTo(fx, 2) : null,
    summary,
    sectors: SECTORS,
    u: universe,
    why,
    q: quotes,
  };
}

function payloadSize(payload) {
  const s = JSON.stringify(payload);
  try { return new TextEncoder().encode(s).length; } catch (e) { return s.length * 3; }
}

function fitLoad(payload, limit = LOAD_LIMIT) {
  const q = payload.q || {};
  let order = (payload.u || []).map((row) => row[0]).filter((k) => Object.prototype.hasOwnProperty.call(q, k));
  while (order.length && payloadSize(payload) > limit) {
    for (const k of order.slice(-25)) delete q[k];
    order = order.slice(0, -25);
  }
  return payload;
}

export function parseKeys(context, max = 400) {
  const raw = queryParam(context, "keys");
  const out = [];
  if (!raw) return out;
  for (const chunk of raw.split(",")) {
    const k = chunk.trim().toUpperCase();
    if (k && !out.includes(k)) out.push(k);
    if (out.length >= max) break;
  }
  return out;
}

export async function handleLoad() {
  const hit = memGet("upbit:snap");
  if (hit) return hit;
  const snap = await buildQuotes(false);
  if (!snap.q || !Object.keys(snap.q).length) return null;
  if (snap.u && snap.u.length) {
    fitLoad(snap);
    memSet("upbit:snap", snap, SNAPSHOT_TTL);
  }
  return snap;
}

// 업비트 화면은 api/load 대신 api/prices 를 부른다 — 유니버스(u)·이유(why)를 함께 내려준다
async function livePayload(context, force) {
  const payload = await buildQuotes(force);
  const keys = parseKeys(context);
  if (!keys.length && (!payload.q || !Object.keys(payload.q).length)) return null;
  if (keys.length) {
    const q = payload.q || {};
    const out = {
      schema: SCHEMA, at: payload.at, fx: payload.fx, usdkrw: payload.usdkrw,
      q: {}, partial: 1,
    };
    for (const k of keys) if (q[k]) out.q[k] = q[k];
    return out;
  }
  return payload;
}

export async function handlePrices(context) {
  return livePayload(context, false);
}

export async function handleRefresh(context) {
  const payload = await livePayload(context, true);
  if (payload.u && payload.u.length && !parseKeys(context).length) {
    const snap = JSON.parse(JSON.stringify(payload));
    fitLoad(snap);
    memSet("upbit:snap", snap, SNAPSHOT_TTL);
  }
  return payload;
}

export async function handleCoins(context) {
  const payload = await buildQuotes(false);
  const u = payload.u || [];
  const text = queryParam(context, "q").trim();
  let idx;
  if (text) {
    const needle = text.replace(/ /g, "").toUpperCase();
    idx = [];
    for (let i = 0; i < u.length; i++) {
      if (String(u[i][0]).toUpperCase().includes(needle) || String(u[i][1]).replace(/ /g, "").toUpperCase().includes(needle)) idx.push(i);
    }
  } else {
    idx = u.map((_, i) => i);
  }
  const offset = Math.max(0, parseInt(queryParam(context, "offset"), 10) || 0);
  let limit = parseInt(queryParam(context, "limit"), 10) || 100;
  limit = Math.max(1, Math.min(200, limit));
  const sel = idx.slice(offset, offset + limit);
  const q = payload.q || {};
  const outU = [];
  const outQ = {};
  for (const i of sel) {
    outU.push(u[i]);
    if (q[u[i][0]] !== undefined) outQ[u[i][0]] = q[u[i][0]];
  }
  return {
    schema: SCHEMA, at: payload.at, fx: payload.fx, usdkrw: payload.usdkrw,
    sectors: SECTORS, total: idx.length, offset,
    u: outU, q: outQ,
  };
}

// ---------------------------------------------------------------------------
// 종목별 HOT 뉴스
// ---------------------------------------------------------------------------
async function newsTarget(context) {
  const raw = queryParam(context, "key").trim();
  if (!raw) return { key: "시장", name: "가상화폐" };  // 키 없음 = 시장 전체 최근 뉴스
  const up = raw.toUpperCase();
  const bm = BASE_MAP[up];
  if (bm) return { key: up, name: bm.name };
  for (const e of BASE_UNIVERSE) {
    if (e.name === raw) return { key: e.key, name: e.name };
  }
  const markets = await upbitMarkets();
  for (const m of markets) {
    const base = m.m.slice(4);
    if (base.toUpperCase() === up || m.k === raw || (m.e || "").toLowerCase() === raw.toLowerCase()) {
      const old = BASE_MAP[base];
      return { key: base, name: old ? old.name : (m.k || base) };
    }
  }
  return null;
}

async function newsFetch(entry) {
  const name = entry.name, tag = entry.key;
  const marketWide = entry.key === "시장";
  let rows = [];
  let src = "";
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
      rows = await newsBing(name + " " + tag, 3500);
      src = "bing";
    }
  } catch (e) { rows = []; }
  if (!marketWide) rows = newsRelevant(rows, name, tag);
  // 국내 코인 매체 RSS + 연합뉴스 마켓 코인 기사 — 더 최신 기사를 합친다
  try {
    const extraRss = (await newsCryptoRss(name, tag, marketWide, 3000)).concat(
      marketWide ? await newsYnaCrypto(3000) : []
    );
    if (extraRss.length) {
      rows = rows.concat(extraRss);
      src = src ? src + "+rss" : "rss";
    }
  } catch (e) {}
  if (newsFreshCount(rows) < 4) {
    try {
      const g = await newsGoogle(marketWide ? "비트코인 코인" : name + " 코인", false, 3500);
      if (g.length) {
        rows = rows.concat(g);
        src = (src + "+google").replace(/^\+/, "");
      }
    } catch (e) {}
  }
  if (newsFinish(rows).length < 4 || newsFreshCount(rows) < 3) {
    try {
      const g = await newsGoogle(marketWide ? "가상화폐" : name + " " + tag, false, 3500);
      if (g.length) {
        rows = rows.concat(g);
        src = (src + "+google").replace(/^\+/, "");
      }
    } catch (e) {}
  }
  return { items: newsFinish(rows), src: src || "none" };
}

export async function handleNews(context) {
  const entry = await newsTarget(context);
  if (!entry) return { schema: NEWS_SCHEMA, items: [], error: "종목을 찾지 못했어요" };
  const ckey = "upbit:news:" + entry.key;
  const cached = memGet(ckey);
  if (cached && Date.now() - cached.t < NEWS_TTL * 1000) {
    return { ...cached.v, cached: true, stale: false, age: Math.floor((Date.now() - cached.t) / 1000) };
  }
  const started = Date.now();
  try {
    const { items, src } = await newsFetch(entry);
    const first = items[0] ? items[0].at : "";
    const payload = {
      schema: NEWS_SCHEMA, key: entry.key, name: entry.name, src,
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
  const markets = await upbitMarkets();
  return { ok: true, version: SCHEMA_VERSION, schema: SCHEMA, universe: markets.length, sectors: SECTORS };
}

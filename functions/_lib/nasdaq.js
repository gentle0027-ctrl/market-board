// 나스닥 전체 보드 — mini-apps/nasdaq/app.py 를 Cloudflare Pages Functions 용으로 옮김
// 무료 플랜 CPU 10ms 안에 들어오도록: 트뤼 스캐너 원본 행(data)을 그대로 캐시해 두고
// 응답에 필요한 종목(상위 300·현재 페이지)만 화면용 객체로 만든다.
import {
  nowIso, num, roundTo, grade, memGet, memSet, cachedJsonString, putJsonStringCache,
  fetchJson, postTv, NEWS_HEADERS, cleanText, compactTime,
  newsFinish, newsFreshCount, newsRelevant, newsGoogle, ago, queryParam,
} from "./common.js";
import { CATEGORIES, CURATED, CURATED_LIST } from "./data/nasdaq.js";

export const SCHEMA = 2;
export const NEWS_SCHEMA = 1;
const SCHEMA_VERSION = "cloudflare-2026-12-20.1";

const QUOTE_TTL = 60;
const SNAPSHOT_TTL = 180;
const INDEX_TTL = 90;
const NEWS_TTL = 90;
const LOAD_SIZE = 300;
const LIST_LIMIT = 100;
const LIST_LIMIT_MAX = 300;
const SCAN_RANGE = 3500;

const CAT_INDEX = {};
CATEGORIES.forEach((name, i) => { CAT_INDEX[name] = i; });
const PICK_KEYS = new Set(CURATED_LIST.filter((e) => e.pick).map((e) => e.key));

const TV_SCAN = "https://scanner.tradingview.com/america/scan";
const TV_COLS = ["close", "change", "volume", "market_cap_basic",
  "Recommend.All", "Recommend.MA", "Recommend.Other", "RSI", "high", "low"];
const SCAN_COLS = ["description", "close", "change", "volume", "market_cap_basic",
  "sector", "industry", "Recommend.All", "RSI", "high", "low"];
const _MEDIA_IND = new Set(["Movies/Entertainment", "Broadcasting", "Cable/Satellite TV",
  "Publishing: Newspapers", "Publishing: Books/Magazines", "Media Conglomerates"]);
const SORT_FIELDS = { mcap: "mcap", rate: "chg", vol: "turn", price: "price", tech: "tech" };

// ---------------------------------------------------------------------------
// 행 접근 헬퍼 (원본 스캐너 행 = {s:"NASDAQ:AAPL", d:[설명, close, change, volume, mcap, sector, industry, Rec.All, RSI, high, low]})
// ---------------------------------------------------------------------------
function symOf(row) {
  const s = row && row.s ? String(row.s) : "";
  const i = s.lastIndexOf(":");
  return i >= 0 ? s.slice(i + 1) : s;
}

function descOf(row, sym) {
  const dd = row && row.d;
  const v = dd ? dd[0] : null;
  return v !== undefined && v !== null && v !== "" ? String(v).trim() : sym;
}

export function categoryOf(sector, industry) {
  const s = sector ? String(sector).trim() : "";
  const ind = industry ? String(industry).trim() : "";
  switch (s) {
    case "Health Technology": case "Health Services": return "바이오·헬스케어";
    case "Finance": return "금융·산업재";
    case "Retail Trade": case "Consumer Non-Durables": return "소비·유통";
    case "Consumer Services": return _MEDIA_IND.has(ind) ? "에너지·통신·미디어" : "소비·유통";
    case "Consumer Durables": return ind === "Motor Vehicles" ? "모빌리티·우주" : "소비·유통";
    case "Technology Services": return "소프트웨어·네트워크";
    case "Electronic Technology":
      if (ind === "Aerospace & Defense") return "모빌리티·우주";
      if (ind === "Telecommunications Equipment") return "소프트웨어·네트워크";
      return "반도체";
    case "Commercial Services": case "Producer Manufacturing": case "Industrial Services":
    case "Distribution Services": case "Process Industries": case "Non-Energy Minerals":
    case "Miscellaneous": return "금융·산업재";
    case "Transportation": return "모빌리티·우주";
    case "Utilities": case "Energy Minerals": case "Communications": return "에너지·통신·미디어";
    default: return "금융·산업재";
  }
}

function sectorFor(sym, row, cur) {
  if (cur && cur.sector) return cur.sector;
  const dd = (row && row.d) || [];
  const sec = categoryOf(dd[5], dd[6]);
  return CAT_INDEX[sec] !== undefined ? sec : "금융·산업재";
}

// ---------------------------------------------------------------------------
// 트레이딩뷰 스캐너 — 나스닥 보통주 전체 1콜
// ---------------------------------------------------------------------------
async function scanFull() {
  const body = {
    filter: [
      { left: "exchange", operation: "in_range", right: ["NASDAQ"] },
      { left: "type", operation: "in_range", right: ["stock"] },
      { left: "subtype", operation: "in_range", right: ["common"] },
    ],
    options: { lang: "en" },
    columns: SCAN_COLS,
    sort: { sortBy: "market_cap_basic", sortOrder: "desc" },
    range: [0, SCAN_RANGE],
  };
  const j = await postTv(TV_SCAN, body, 6000);
  const data = (j && j.data) || [];
  return data.length ? data : null;
}

// mrank(같은 회사 복수 클래스를 한 순위로) 와 key→행 인덱스는 스캔당 한 번만 계산
function ensureMeta(raw) {
  if (raw.mranks) return raw;
  const data = raw.data;
  const mranks = new Array(data.length);
  const rankByDesc = new Map();
  const byKey = new Map();
  let pos = 0;
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const sym = symOf(row);
    if (!sym) continue;
    const dd = row.d || [];
    const mcap = num(dd[4]);
    let mrank = null;
    if (mcap !== null) {
      const dkey = descOf(row, sym).toLowerCase();
      mrank = rankByDesc.get(dkey);
      if (mrank === undefined) { pos += 1; mrank = pos; rankByDesc.set(dkey, mrank); }
    }
    mranks[i] = mrank;
    byKey.set(sym, i);
  }
  raw.mranks = mranks;
  raw.byKey = byKey;
  return raw;
}

export async function fullRaw(force = false) {
  if (!force) {
    const hit = memGet("nd:raw");
    if (hit) return hit;
  }
  let data = null;
  try { data = await scanFull(); } catch (e) { data = null; }
  if (!data) return memGet("nd:raw") || null;
  const raw = ensureMeta({ data, at: nowIso(), ts: Math.floor(Date.now() / 1000) });
  memSet("nd:raw", raw, QUOTE_TTL);
  return raw;
}

function quoteFromRow(raw, i) {
  const row = raw.data[i];
  const sym = symOf(row);
  const dd = row.d || [];
  const cur = CURATED[sym];
  const sec = sectorFor(sym, row, cur);
  const price = num(dd[1]);
  const chg = num(dd[2]);
  const vol = num(dd[3]);
  const mcap = num(dd[4]);
  const rec = num(dd[7]);
  const rsi = num(dd[8]);
  const turn = vol !== null && price !== null ? vol * price : null;
  const q = {
    name: cur ? cur.name : descOf(row, sym),
    sec,
    sc: CAT_INDEX[sec] !== undefined ? CAT_INDEX[sec] : 0,
    price: roundTo(price, 4),
    chg: roundTo(chg, 2),
    high: roundTo(num(dd[9]), 4),
    low: roundTo(num(dd[10]), 4),
    vol: vol === null ? null : Math.trunc(vol),
    turn: turn === null ? null : Math.trunc(turn),
    mcap: mcap === null ? null : Math.trunc(mcap),
    t: { a: roundTo(rec, 2), r: roundTo(rsi, 1), k: grade(rec) },
    mrank: raw.mranks[i],
  };
  if (cur && cur.pick) { q.pick = 1; q.why = cur.pick; }
  return q;
}

// ---------------------------------------------------------------------------
// 지수 NDX
// ---------------------------------------------------------------------------
async function indexQuote(force = false) {
  if (!force) {
    const hit = memGet("nd:idx");
    if (hit) return hit;
  }
  let rows = null;
  try {
    const j = await postTv(TV_SCAN, { symbols: { tickers: ["NASDAQ:NDX"], query: { types: [] } }, columns: ["close", "change", "high", "low"] }, 4000);
    const row = ((j && j.data) || [])[0];
    if (row) {
      const vals = row.d || [];
      rows = { close: vals[0], change: vals[1], high: vals[2], low: vals[3] };
    }
  } catch (e) { rows = null; }
  const close = rows ? num(rows.close) : null;
  if (close === null) return memGet("nd:idx") || null;
  const payload = {
    sym: "NDX", name: "NASDAQ 100",
    price: close, chg: num(rows.change), high: num(rows.high), low: num(rows.low),
    at: nowIso(), ts: Math.floor(Date.now() / 1000),
  };
  memSet("nd:idx", payload, INDEX_TTL);
  return payload;
}

// ---------------------------------------------------------------------------
// /api/load · /api/refresh — 시총 상위 300 + 전체 통계
// ---------------------------------------------------------------------------
export async function buildPayload(force = false) {
  const raw = await fullRaw(force);
  if (!raw || !raw.data || !raw.data.length) return null;
  const idx = await indexQuote(force);
  const data = raw.data;

  let up = 0, down = 0, flat = 0, total = 0, acc = 0, picks = 0;
  for (let i = 0; i < data.length; i++) {
    const dd = data[i].d || [];
    const price = num(dd[1]);
    const c = num(dd[2]);
    if (price !== null && c !== null && c !== undefined) {
      total += 1;
      if (c > 0) up += 1; else if (c < 0) down += 1; else flat += 1;
      acc += c;
    }
    const sym = symOf(data[i]);
    if (PICK_KEYS.has(sym)) picks += 1;
  }
  const stats = { up, down, flat, avg: total ? roundTo(acc / total, 2) : null, total };

  const top100 = [];
  const seenRank = new Set();
  for (let i = 0; i < data.length; i++) {
    const r = raw.mranks[i];
    if (!r || r > 100 || seenRank.has(r)) continue;
    seenRank.add(r);
    top100.push(symOf(data[i]));
    if (top100.length >= 100) break;
  }

  const top = Math.min(LOAD_SIZE, data.length);
  const keys = new Array(top);
  const quotes = {};
  for (let i = 0; i < top; i++) {
    const k = symOf(data[i]);
    keys[i] = k;
    quotes[k] = quoteFromRow(raw, i);
  }
  return {
    schema: SCHEMA,
    at: raw.at || nowIso(),
    totalCount: data.length,
    count: top,
    index: idx,
    categories: CATEGORIES.map((name, i) => ({ name, sc: i })),
    sectors: CATEGORIES,
    picks,
    stats,
    top100,
    keys,
    quotes,
    failed: [],
  };
}

export async function handleLoad() {
  // 최종 JSON 문자열을 메모리+C Cache API 에 통째로 — 반복 요청은 CPU 거의 0
  return await cachedJsonString("nasdaq:snap:v1", SNAPSHOT_TTL, () => buildPayload(false));
}

export async function handleRefresh() {
  const snap = await buildPayload(true);
  if (!snap) return null;
  const str = JSON.stringify(snap);
  await putJsonStringCache("nasdaq:snap:v1", SNAPSHOT_TTL, str);
  return str;
}

// ---------------------------------------------------------------------------
// /api/list — 검색·필터·정렬·페이지네이션
// ---------------------------------------------------------------------------
export async function handleList(context) {
  const sp = new URL(context.request.url).searchParams;
  const intParam = (name, def) => {
    const v = parseInt(sp.get(name) || "", 10);
    return isFinite(v) ? v : def;
  };
  const offset = Math.max(0, intParam("offset", 0));
  let limit = intParam("limit", LIST_LIMIT);
  limit = Math.max(1, Math.min(LIST_LIMIT_MAX, limit));
  const q = (sp.get("q") || "").trim();
  const cat = (sp.get("cat") || "all").trim();
  const catsRaw = (sp.get("cats") || "").trim();
  const chgsRaw = (sp.get("chgs") || "").trim();
  const techsRaw = (sp.get("techs") || "").trim();
  const turnsRaw = (sp.get("turns") || "").trim();
  const mcapsRaw = (sp.get("mcaps") || "").trim();
  let sort = (sp.get("sort") || "mcap").trim().toLowerCase();
  const dirn = (sp.get("dir") || "desc").trim().toLowerCase();
  if (!SORT_FIELDS[sort]) sort = "mcap";

  const raw = await fullRaw(false);
  if (!raw || !raw.data || !raw.data.length) return null;
  const data = raw.data;

  let cats = catsRaw.split(",").map((c) => c.trim()).filter((c) => c && c !== "all");
  if (!cats.length && cat && cat !== "all") cats = [cat];
  const chgs = chgsRaw.split(",").map((c) => c.trim()).filter((c) => ["up", "down", "surge", "drop"].includes(c));
  const techs = techsRaw.split(",").map((c) => c.trim()).filter((c) => ["buy", "neutral", "sell"].includes(c));
  const turns = turnsRaw.split(",").map((c) => c.trim()).filter((c) => ["t10m", "t100m", "t1b"].includes(c));
  const mcaps = mcapsRaw.split(",").map((c) => c.trim()).filter((c) => ["mega", "mid", "small"].includes(c));
  const ql = q ? q.toLowerCase() : "";

  // 필터 통과한 행 인덱스만 남긴다
  const idxs = [];
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const sym = symOf(row);
    if (!sym) continue;
    const dd = row.d || [];
    const cur = CURATED[sym];

    if (cats.length) {
      const sec = sectorFor(sym, row, cur);
      let ok = false;
      for (const c of cats) {
        if (c === "__pick__") { if (cur && cur.pick) { ok = true; break; } }
        else if (sec === c) { ok = true; break; }
      }
      if (!ok) continue;
    }
    if (chgs.length) {
      const v = num(dd[2]);
      if (v === null) continue;
      let ok = false;
      for (const c of chgs) {
        if ((c === "up" && v > 0) || (c === "down" && v < 0) || (c === "surge" && v >= 5) || (c === "drop" && v <= -3)) { ok = true; break; }
      }
      if (!ok) continue;
    }
    if (techs.length) {
      const k = grade(dd[7]);
      if (k === null) continue;
      let ok = false;
      for (const c of techs) {
        if ((c === "buy" && (k === 3 || k === 4)) || (c === "neutral" && k === 2) || (c === "sell" && (k === 0 || k === 1))) { ok = true; break; }
      }
      if (!ok) continue;
    }
    if (turns.length) {
      const vol = num(dd[3]), price = num(dd[1]);
      if (vol === null || price === null) continue;
      const t = vol * price;
      let ok = false;
      for (const c of turns) {
        if ((c === "t10m" && t >= 1e7) || (c === "t100m" && t >= 1e8) || (c === "t1b" && t >= 1e9)) { ok = true; break; }
      }
      if (!ok) continue;
    }
    if (mcaps.length) {
      const m = num(dd[4]);
      if (m === null) continue;
      let ok = false;
      for (const c of mcaps) {
        if ((c === "mega" && m >= 1e11) || (c === "mid" && m >= 1e10 && m < 1e11) || (c === "small" && m < 1e10)) { ok = true; break; }
      }
      if (!ok) continue;
    }
    if (ql) {
      const desc = descOf(row, sym).toLowerCase();
      const nm = (cur ? cur.name : desc).toLowerCase();
      const en = (cur ? cur.en : desc).toLowerCase();
      if (!sym.toLowerCase().includes(ql) && !nm.includes(ql) && !en.includes(ql)) continue;
    }
    idxs.push(i);
  }

  const sortsRaw = (sp.get("sorts") || "").trim();
  const sortsList = [];
  for (const part of sortsRaw.split(",")) {
    const p = part.trim();
    if (!p) continue;
    const pieces = p.split(":");
    const sk = pieces[0].trim().toLowerCase();
    const sd = pieces.length > 1 ? pieces[1].trim().toLowerCase() : "desc";
    if (SORT_FIELDS[sk]) sortsList.push([SORT_FIELDS[sk], sd !== "asc"]);
  }
  const valFor = (i, fld) => {
    const dd = data[i].d || [];
    if (fld === "chg") return num(dd[2]);
    if (fld === "turn") { const v = num(dd[3]), p = num(dd[1]); return v === null || p === null ? null : v * p; }
    if (fld === "price") return num(dd[1]);
    if (fld === "tech") return num(dd[7]);
    return num(dd[4]);
  };

  let ordered;
  if (sortsList.length <= 1) {
    const fld = sortsList.length ? sortsList[0][0] : SORT_FIELDS[sort];
    const rev = sortsList.length ? sortsList[0][1] : dirn !== "asc";
    const vals = [];
    const missing = [];
    for (const i of idxs) {
      const v = valFor(i, fld);
      if (v === null || v === undefined) missing.push(i);
      else vals.push([v, i]);
    }
    vals.sort((a, b) => (rev ? b[0] - a[0] : a[0] - b[0]));
    ordered = new Array(vals.length + missing.length);
    for (let i = 0; i < vals.length; i++) ordered[i] = vals[i][1];
    for (let i = 0; i < missing.length; i++) ordered[vals.length + i] = missing[i];
  } else {
    const n = idxs.length;
    const scores = new Map();
    for (const i of idxs) scores.set(i, 0);
    for (let si = 0; si < sortsList.length; si++) {
      const [fld, rev] = sortsList[si];
      const w = 1.0 / (1.0 + si * 0.35);
      const vals = [];
      const missing = [];
      for (const i of idxs) {
        const v = valFor(i, fld);
        if (v === null || v === undefined) missing.push(i);
        else vals.push([v, i]);
      }
      vals.sort((a, b) => (rev ? b[0] - a[0] : a[0] - b[0]));
      let ri = 0;
      const vn = vals.length;
      while (ri < vn) {
        let rj = ri + 1;
        const vri = vals[ri][0];
        while (rj < vn && vals[rj][0] === vri) rj++;
        const avgRank = (ri + rj - 1) / 2.0;
        for (let rk = ri; rk < rj; rk++) {
          const key = vals[rk][1];
          scores.set(key, scores.get(key) + w * avgRank);
        }
        ri = rj;
      }
      for (const ms of missing) scores.set(ms, scores.get(ms) + w * n);
    }
    ordered = idxs.slice().sort((a, b) => scores.get(a) - scores.get(b));
  }

  const total = ordered.length;
  const items = [];
  const end = Math.min(offset + limit, ordered.length);
  for (let p = offset; p < end; p++) {
    const i = ordered[p];
    const it = quoteFromRow(raw, i);
    it.key = symOf(data[i]);
    items.push(it);
  }
  return {
    schema: SCHEMA, at: raw.at || nowIso(),
    total, all: data.length,
    offset, limit, sort, dir: dirn, cat, cats, chgs, techs, q,
    items,
  };
}

// ---------------------------------------------------------------------------
// /api/quote — 관심종목 직접 추가용 (?q=AAPL,PLTR)
// ---------------------------------------------------------------------------
function tvQuoteOf(row) {
  if (!row) return null;
  const close = num(row.close);
  if (close === null) return null;
  const vol = num(row.volume);
  const rec = row["Recommend.All"];
  return {
    price: close,
    cur: "USD",
    chg: num(row.change),
    high: num(row.high),
    low: num(row.low),
    vol,
    turn: vol !== null ? vol * close : null,
    mcap: num(row.market_cap_basic),
    mcur: "USD",
    t: {
      a: rec === null || rec === undefined ? null : roundTo(Number(rec), 2),
      m: row["Recommend.MA"] === null || row["Recommend.MA"] === undefined ? null : roundTo(Number(row["Recommend.MA"]), 2),
      o: row["Recommend.Other"] === null || row["Recommend.Other"] === undefined ? null : roundTo(Number(row["Recommend.Other"]), 2),
      r: row["RSI"] === null || row["RSI"] === undefined ? null : roundTo(Number(row["RSI"]), 1),
      k: grade(rec),
    },
  };
}

async function tvScanSymbols(symbols, columns, timeoutMs = 4000) {
  const j = await postTv(TV_SCAN, { symbols: { tickers: symbols, query: { types: [] } }, columns }, timeoutMs);
  const out = {};
  for (const row of (j && j.data) || []) {
    const sym = row && row.s;
    const vals = row && row.d;
    if (!sym || !Array.isArray(vals) || !vals.length) continue;
    const rec = {};
    for (let i = 0; i < columns.length; i++) rec[columns[i]] = i < vals.length ? vals[i] : null;
    out[sym] = rec;
  }
  return out;
}

export async function handleQuote(context) {
  const raw = queryParam(context, "q");
  let syms = raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 12);
  syms = syms.filter((s) => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s));
  if (!syms.length) return { schema: SCHEMA, quotes: {}, error: "종목을 찾지 못했어요" };
  const uni = await fullRaw(false);
  if (!uni) return null;
  const quotes = {};
  const missing = [];
  for (const ticker of syms) {
    const i = uni.byKey.get(ticker);
    if (i !== undefined) {
      const q = quoteFromRow(uni, i);
      q.name = (CURATED[ticker] && CURATED[ticker].name) || descOf(uni.data[i], ticker);
      quotes[ticker] = q;
    } else {
      missing.push(ticker);
    }
  }
  if (missing.length) {
    let rows = {};
    try {
      rows = await tvScanSymbols(missing.map((s) => "NASDAQ:" + s), TV_COLS, 5000);
      const miss2 = missing.filter((s) => !rows["NASDAQ:" + s]);
      if (miss2.length) {
        const rows2 = await tvScanSymbols(miss2, TV_COLS, 4000);
        for (const k of Object.keys(rows2)) rows[k] = rows2[k];
      }
    } catch (e) {
      if (!Object.keys(quotes).length) return { schema: SCHEMA, quotes: {}, error: String(e && e.message || e).slice(0, 120) };
      rows = {};
    }
    for (const sym of Object.keys(rows)) {
      const qq = tvQuoteOf(rows[sym]);
      if (!qq) continue;
      const ticker = sym.split(":").pop();
      const cur = CURATED[ticker] || {};
      qq.name = cur.name || ticker;
      qq.sec = cur.sector || "";
      qq.sc = CAT_INDEX[qq.sec];
      quotes[ticker] = qq;
    }
  }
  return { schema: SCHEMA, at: nowIso(), quotes };
}

// ---------------------------------------------------------------------------
// 종목별 뉴스 — 네이버 해외주식 → 구글 뉴스(한국어·영어)
// ---------------------------------------------------------------------------
async function newsTarget(context) {
  const key = queryParam(context, "key").trim().toUpperCase();
  if (!key) {
    // 시장 전체 최근 뉴스: 시총 상위 4종목의 네이버 해외주식 뉴스를 합쳐 최신순으로
    const raw = await fullRaw(false);
    const ncodes = [];
    if (raw && raw.data && raw.mranks) {
      const seen = new Set();
      for (let i = 0; i < raw.data.length && ncodes.length < 4; i++) {
        const r = raw.mranks[i];
        if (!r || seen.has(r)) continue;
        seen.add(r);
        const sym = symOf(raw.data[i]);
        if (sym && /^[A-Z][A-Z0-9.\-]{0,9}$/.test(sym)) ncodes.push(sym + ".O");
      }
    }
    return { key: "MARKET", name: "나스닥", en: "NASDAQ", ticker: "NASDAQ", ncode: "", ncodes, strict: false, market: true };
  }
  if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(key)) return null;
  const cur = CURATED[key];
  const uni = await fullRaw(false);
  const idx = uni && uni.byKey ? uni.byKey.get(key) : undefined;
  if (idx !== undefined) {
    const desc = descOf(uni.data[idx], key);
    return {
      key,
      name: (cur && cur.name) || desc || key,
      en: (cur && cur.en) || desc || key,
      ticker: key,
      ncode: (cur && cur.ncode) || (key + ".O"),
    };
  }
  if (cur) return { key, name: cur.name, en: cur.en, ticker: key, ncode: cur.ncode };
  return { key, name: key, en: key, ticker: key, ncode: key + ".O", strict: true };
}

async function newsNaverUs(ncode) {
  const j = await fetchJson("https://api.stock.naver.com/news/worldStock/" + encodeURIComponent(ncode) + "?pageSize=20&page=1", { headers: NEWS_HEADERS }, 3500);
  const rows = [];
  if (!Array.isArray(j)) return rows;
  for (const it of j) {
    if (!it || typeof it !== "object") continue;
    const title = cleanText(it.tit);
    if (!title) continue;
    rows.push({
      t: title,
      p: cleanText(it.ohnm, 24),
      at: compactTime(it.dt),
      s: cleanText(it.subcontent, 200),
    });
  }
  return rows;
}

async function newsFetch(target) {
  let rows = [];
  let src = "";
  if (target.market) {
    const groups = await Promise.all((target.ncodes || []).map((nc) => newsNaverUs(nc).catch(() => [])));
    for (const g of groups) rows = rows.concat(g);
    return { items: newsFinish(rows), src: rows.length ? "naver" : "none" };
  }
  try {
    rows = await newsNaverUs(target.ncode);
    src = "naver";
  } catch (e) { rows = []; }
  rows = newsRelevant(rows, target.name, target.ticker);
  if (newsFinish(rows).length < 4 || newsFreshCount(rows) < 3) {
    try {
      const extra = await newsGoogle((target.name || target.ticker) + " 주가", false, 3500);
      if (extra.length) {
        rows = rows.concat(newsRelevant(extra, target.name, target.ticker));
        src = (src + "+google").replace(/^\+/, "");
      }
    } catch (e) {}
  }
  if (newsFinish(rows).length < 3 || newsFreshCount(rows) < 3) {
    try {
      const extra = await newsGoogle((target.en || target.ticker) + " stock", true, 3500);
      if (extra.length) {
        rows = rows.concat(newsRelevant(extra, target.name, target.ticker));
        src = (src + "+google_en").replace(/^\+/, "");
      }
    } catch (e) {}
  }
  if (target.strict) {
    const t = target.ticker.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pat = new RegExp("(?<![a-z0-9])" + t + "(?![a-z0-9])");
    rows = rows.filter((r) => pat.test(((r.t || "") + " " + (r.s || "")).toLowerCase()));
  }
  return { items: newsFinish(rows), src: src || "none" };
}

export async function handleNews(context) {
  const target = await newsTarget(context);
  if (!target) return { schema: NEWS_SCHEMA, items: [], error: "종목을 찾지 못했어요" };
  const ckey = "nasdaq:news:" + target.key;
  const cached = memGet(ckey);
  if (cached && Date.now() - cached.t < NEWS_TTL * 1000) {
    return { ...cached.v, cached: true, stale: false, age: Math.floor((Date.now() - cached.t) / 1000) };
  }
  const started = Date.now();
  try {
    const { items, src } = await newsFetch(target);
    const first = items[0] ? items[0].at : "";
    const payload = {
      schema: NEWS_SCHEMA, key: target.key, name: target.name, mk: "us", src,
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
  const snap = await fullRaw(false);
  return {
    ok: true, version: SCHEMA_VERSION, schema: SCHEMA,
    universe: CURATED_LIST.length, totalCount: snap ? snap.data.length : 0,
    categories: CATEGORIES.length,
  };
}

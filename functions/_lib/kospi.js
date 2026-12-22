// 코스피 보통주 전체 보드 — mini-apps/finance/app.py 를 Cloudflare Pages Functions 용으로 옮김
import {
  nowIso, isoFromMs, num, roundTo, grade, edgeMemo, memGet, memSet, byteLength, mapLimit,
  fetchJson, postTv, JSON_HEADERS_FETCH, NEWS_HEADERS,
  cleanText, compactTime, newsFinish, newsFreshCount, newsGoogle, ago, queryParam,
} from "./common.js";
import { SECTORS, IND_GROUP, SECTOR_FALLBACK, SECTOR_FIX, PICKS } from "./data/kospi.js";

export const SCHEMA = 11;
export const NEWS_SCHEMA = 1;
const SCHEMA_VERSION = "cloudflare-2026-12-20.1";

const SECTOR_IDX = {};
SECTORS.forEach((s, i) => { SECTOR_IDX[s] = i; });
const DEFAULT_SECTOR = "지주/기타";

const STOCK_TTL = 12;
const UNI_TTL = 6 * 3600;
const TV_TTL = 300;
const NEWS_TTL = 90;
const SNAPSHOT_TTL = 600;
const LOAD_QUOTES = 320;
const LOAD_LIMIT = 62000;
const NAVER_BATCH = 50;
const MAX_UNIVERSE = 1200;
const TV_CHUNK = 800;
const MAX_WATCH = 24;

const NAVER_MV_URL = "https://m.stock.naver.com/api/stocks/marketValue/KOSPI";
const NAVER_MV_PAGE = 100;
const NAVER_MV_MAX_PAGES = 40;
const NAVER_BATCH_URL = "https://polling.finance.naver.com/api/realtime/domestic/stock/";
const TV_SCAN = "https://scanner.tradingview.com/korea/scan";

// ---------------------------------------------------------------------------
// 산업군 · 유니버스
// ---------------------------------------------------------------------------
export function sectorOf(name, tvSector, tvIndustry) {
  const n = String(name || "").trim();
  if (n.includes("조선") || n.endsWith("중공업") || n.includes("해양")) return "방산/조선";
  let group = IND_GROUP[String(tvIndustry || "").trim()];
  if (group) return group;
  group = SECTOR_FALLBACK[String(tvSector || "").trim()];
  if (group) return group;
  return DEFAULT_SECTOR;
}

async function tvScanSymbols(symbols, columns, timeoutMs = 5000) {
  if (!symbols.length) return {};
  const groups = [];
  for (let i = 0; i < symbols.length; i += TV_CHUNK) groups.push(symbols.slice(i, i + TV_CHUNK));
  const results = await Promise.all(groups.map((tickers) =>
    postTv(TV_SCAN, { symbols: { tickers, query: { types: [] } }, columns }, timeoutMs).catch(() => null)
  ));
  const out = {};
  for (const j of results) {
    for (const row of (j && j.data) || []) {
      if (row && row.s) out[row.s] = row.d || [];
    }
  }
  return out;
}

async function mvPage(page) {
  const j = await fetchJson(NAVER_MV_URL + "?page=" + page + "&pageSize=" + NAVER_MV_PAGE, { headers: JSON_HEADERS_FETCH }, 3500);
  return { stocks: (j && j.stocks) || [], total: num(j && j.totalCount) };
}

async function naverKospiList() {
  let first;
  try {
    first = await mvPage(1);
  } catch (e) {
    return [];
  }
  const rows = first.stocks.slice();
  const total = first.total;
  let pages = 1;
  if (total) pages = Math.max(1, Math.min(NAVER_MV_MAX_PAGES, Math.ceil(total / NAVER_MV_PAGE)));
  if (pages > 1) {
    const pageNums = [];
    for (let p = 2; p <= pages; p++) pageNums.push(p);
    // 동시 연결 6개 제한에 막히지 않게 6개씩 나눠 받는다
    const got = await mapLimit(pageNums, 6, (p) => mvPage(p).catch(() => ({ stocks: [] })));
    for (const g of got) for (const s of (g && g.stocks) || []) rows.push(s);
  }
  const out = [];
  const seen = new Set();
  for (const x of rows) {
    const code = String((x && x.itemCode) || "").trim();
    if (!code || seen.has(code)) continue;
    if ((x.stockEndType || "stock") !== "stock") continue;
    if (!code.endsWith("0")) continue;
    seen.add(code);
    const cap = num(String(x.marketValue || "").replace(/,/g, ""));
    out.push({ code, name: String(x.stockName || code).trim(), navcap: cap ? Math.round(cap * 1e8) : 0 });
    if (out.length >= MAX_UNIVERSE) break;
  }
  return out;
}

async function buildUniverse() {
  const listed = await naverKospiList();
  if (!listed.length) return null;
  let meta = {};
  try {
    meta = await tvScanSymbols(listed.map((x) => "KRX:" + x.code), ["sector", "industry", "market_cap_basic"], 5500);
  } catch (e) { meta = {}; }
  const rows = [];
  for (const { code, name, navcap } of listed) {
    const tv = meta["KRX:" + code] || [];
    const tvSector = tv[0] ? String(tv[0]) : "";
    const tvIndustry = tv[1] ? String(tv[1]) : "";
    const sector = SECTOR_FIX[code] || sectorOf(name, tvSector, tvIndustry);
    const tvCap = tv[2] !== undefined && tv[2] !== null && tv[2] !== "" ? num(tv[2]) : null;
    // 표시·정렬에 쓰는 실시간 시가총액(q.mcap = 네이버 marketValue)과 같은 출처인 네이버 값을 우선해
    // 시총 순위(#N)가 화면에 보이는 시총 금액과 어긋나지 않게 한다 (TV 값은 네이버 값이 없을 때만)
    const cap = navcap || tvCap || 0;
    rows.push({ code, name, sec: sector, cap });
  }
  rows.sort((a, b) => b.cap - a.cap);
  return {
    sectors: SECTORS,
    rows: rows.map((e) => [e.code, e.name, SECTOR_IDX[e.sec] !== undefined ? SECTOR_IDX[e.sec] : SECTORS.length - 1, Math.round((e.cap || 0) / 1e8)]),
  };
}

export async function universe(force = false) {
  if (force) {
    const v = await buildUniverse().catch(() => null);
    if (v) { memSet("kospi:uni", v, UNI_TTL); return v; }
  }
  const v = await edgeMemo("kospi:uni:v2", UNI_TTL, buildUniverse);
  if (v && v.rows && v.rows.length) return v;
  const prev = memGet("kospi:uni");
  return prev || { sectors: SECTORS, rows: [] };
}

// ---------------------------------------------------------------------------
// 테크니컬즈 — 트레이딩뷰 스캐너 (전 종목 1~2콜)
// ---------------------------------------------------------------------------
async function fetchTech(codes) {
  const got = await tvScanSymbols(codes.map((c) => "KRX:" + c), ["Recommend.All", "RSI"], 5000);
  const out = {};
  for (const sym of Object.keys(got)) {
    const code = sym.split(":").pop();
    const vals = got[sym] || [];
    const a = vals.length > 0 ? num(vals[0]) : null;
    const r = vals.length > 1 ? num(vals[1]) : null;
    out[code] = [a === null ? null : roundTo(a, 2), r === null ? null : roundTo(r, 1), grade(a)];
  }
  return Object.keys(out).length ? out : null;
}

async function tvTech(codes, force = false) {
  if (force) {
    const v = await fetchTech(codes).catch(() => null);
    if (v) { memSet("kospi:tech", { tech: v, at: Date.now() }, TV_TTL); return { tech: v, at: Date.now() }; }
    const prev = memGet("kospi:tech");
    return prev || { tech: {}, at: null };
  }
  const v = await edgeMemo("kospi:tech:v1", TV_TTL, async () => {
    const got = await fetchTech(codes).catch(() => null);
    return got ? { tech: got, at: Date.now() } : null;
  });
  return v || memGet("kospi:tech") || { tech: {}, at: null };
}

// ---------------------------------------------------------------------------
// 시세 — 네이버 증권 국내 주식 (50종목씩 병렬)
// ---------------------------------------------------------------------------
function truncOrNull(v) {
  const f = num(v);
  return f === null ? null : Math.trunc(f);
}

function quoteRow(row) {
  const code = row && row.itemCode;
  const price = num(row.closePriceRaw || row.closePrice);
  if (!code || price === null) return null;
  const turn = num(row.accumulatedTradingValueRaw);
  const mcap = num(row.marketValueFullRaw || row.marketValue);
  return [
    Math.round(price),
    roundTo(num(row.fluctuationsRatioRaw || row.fluctuationsRatio), 2),
    truncOrNull(row.highPriceRaw || row.highPrice),
    truncOrNull(row.lowPriceRaw || row.lowPrice),
    truncOrNull(row.accumulatedTradingVolumeRaw),
    turn ? Math.round(turn / 1e8) : null,
    mcap ? Math.round(mcap / 1e8) : null,
  ];
}

async function naverQuotes(codes) {
  const uniq = Array.from(new Set(codes.filter(Boolean)));
  const out = {};
  if (!uniq.length) return out;
  const chunks = [];
  for (let i = 0; i < uniq.length; i += NAVER_BATCH) chunks.push(uniq.slice(i, i + NAVER_BATCH));
  const results = await mapLimit(chunks, 6, (chunk) =>
    fetchJson(NAVER_BATCH_URL + chunk.join(","), { headers: JSON_HEADERS_FETCH }, 4500).catch(() => null)
  );
  for (const j of results) {
    for (const row of (j && j.datas) || []) {
      const vals = quoteRow(row);
      if (vals) out[row.itemCode] = vals;
    }
  }
  return out;
}

async function quotesFor(codes, force = false) {
  const rec = memGet("kospi:quotes") || { by: {}, at: null };
  let by = rec.by || {};
  let at = rec.at || null;
  const fresh = !force && at && (Date.now() - at) < STOCK_TTL * 1000;
  if (fresh && codes.every((c) => by[c])) return { by, at };
  let got = {};
  try { got = await naverQuotes(codes); } catch (e) { got = {}; }
  if (Object.keys(got).length) {
    by = { ...by, ...got };
    at = Date.now();
    memSet("kospi:quotes", { by, at }, STOCK_TTL);
  }
  return { by, at };
}

// ---------------------------------------------------------------------------
// 응답 조립
// ---------------------------------------------------------------------------
function compact(rows, by, tech, qat) {
  const stale = qat && (Date.now() - qat) > 300000 ? 1 : 0;
  const q = {};
  for (const r of rows) {
    const code = r[0];
    const base = by[code];
    if (!base) continue;
    const t = tech[code] || [null, null, null];
    q[code] = [base[0], base[1], base[2], base[3], base[4], base[5], base[6],
      t[0], t[1], t[2], stale];
  }
  return q;
}

export async function boardPayload(force = false, quoteLimit = null) {
  const uni = await universe();
  const rows = uni.rows || [];
  if (!rows.length) return null;
  const codes = rows.map((r) => r[0]);
  const wanted = quoteLimit ? codes.slice(0, quoteLimit) : codes;
  const [quot, techRes] = await Promise.all([
    quotesFor(wanted, force),
    tvTech(codes, force),
  ]);
  const by = quot.by || {};
  const wantedSet = new Set(wanted);
  const sel = rows.filter((r) => wantedSet.has(r[0]));
  const q = compact(sel, by, techRes.tech || {}, quot.at);
  return {
    schema: SCHEMA,
    at: nowIso(),
    tv_at: isoFromMs(techRes.at || null),
    s: uni.sectors || SECTORS,
    u: rows.map((r) => [r[0], r[1], r[2]]),
    q,
    pick: PICKS,
    count: Object.keys(q).length,
    universe: rows.length,
    full: 1,
  };
}

export async function slicePayload(codes, rowsSel = null, force = false) {
  const uni = await universe();
  const allRows = uni.rows || [];
  const want = new Set(codes);
  const sel = (rowsSel || allRows).filter((r) => want.has(r[0]));
  const [quot, techRes] = await Promise.all([
    quotesFor(codes, force),
    tvTech(allRows.map((r) => r[0]), false),
  ]);
  return {
    schema: SCHEMA,
    at: nowIso(),
    s: uni.sectors || SECTORS,
    u: sel.map((r) => [r[0], r[1], r[2]]),
    q: compact(sel, quot.by || {}, techRes.tech || {}, quot.at),
    count: sel.length,
  };
}

function fitLoad(payload, limit = LOAD_LIMIT) {
  let text = JSON.stringify(payload);
  let bytes = byteLength(text);
  while (bytes > limit && payload.q && Object.keys(payload.q).length) {
    const keys = Object.keys(payload.q).slice(-40);
    for (const k of keys) delete payload.q[k];
    text = JSON.stringify(payload);
    bytes = byteLength(text);
  }
  return payload;
}

export async function handleLoad() {
  const hit = memGet("kospi:snap");
  if (hit) return hit;
  const snap = await boardPayload(false, LOAD_QUOTES);
  if (!snap) return null;
  fitLoad(snap);
  memSet("kospi:snap", snap, SNAPSHOT_TTL);
  return snap;
}

export async function handleStocks(context) {
  const uni = await universe();
  const rows = uni.rows || [];
  if (!rows.length) return null;
  let offset = parseInt(queryParam(context, "offset"), 10) || 0;
  let limit = parseInt(queryParam(context, "limit"), 10) || 100;
  offset = Math.max(0, offset);
  limit = Math.max(1, Math.min(200, limit));
  const text = queryParam(context, "q").trim();
  let idx = rows.map((_, i) => i);
  if (text) {
    const needle = text.replace(/ /g, "").toUpperCase();
    idx = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (String(r[1] || "").replace(/ /g, "").toUpperCase().includes(needle) || String(r[0]).toUpperCase().includes(needle)) idx.push(i);
    }
  }
  const sel = idx.slice(offset, offset + limit);
  const selRows = sel.map((i) => rows[i]);
  const force = ["1", "true", "yes"].includes(queryParam(context, "force"));
  const payload = await slicePayload(selRows.map((r) => r[0]), selRows, force);
  payload.offset = offset;
  payload.total = idx.length;
  return payload;
}

export function keysFromRequest(context) {
  const url = new URL(context.request.url);
  const raw = url.searchParams.get("keys") || url.searchParams.get("key") || "";
  if (!raw) return [];
  const out = [];
  for (const chunk of raw.split(",")) {
    const code = chunk.trim().replace(/[^0-9A-Za-z]/g, "");
    if (code) out.push(code.toUpperCase());
    if (out.length >= 400) break;
  }
  return out;
}

export function parseQ(q) {
  const items = [];
  for (const chunk of String(q || "").split(",")) {
    const c = chunk.trim();
    if (!c) continue;
    let sym = c, kind = "";
    const pos = c.indexOf("|");
    if (pos >= 0) { sym = c.slice(0, pos).trim(); kind = c.slice(pos + 1).trim(); }
    items.push({ sym: sym.trim(), kind: kind.trim() });
  }
  return items;
}

async function yahooQuote(yfSym) {
  let lastErr = null;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      const j = await fetchJson(
        "https://" + host + "/v8/finance/chart/" + encodeURIComponent(yfSym) + "?interval=1d&range=5d",
        { headers: JSON_HEADERS_FETCH }, 3500
      );
      const res = ((j || {}).chart || {}).result;
      if (!res || !res.length) {
        lastErr = (((j || {}).chart || {}).error || {}).description || "no result";
        continue;
      }
      const meta = res[0].meta || {};
      const price = num(meta.regularMarketPrice);
      if (price === null) { lastErr = "no price"; continue; }
      const prev = num(meta.chartPreviousClose);
      let chg = num(meta.regularMarketChangePercent);
      if (chg === null && prev) chg = roundTo((price / prev - 1.0) * 100.0, 4);
      return {
        p: price,
        cu: meta.currency || "USD",
        ch: chg,
        v: num(meta.regularMarketVolume),
        n: meta.shortName || meta.longName || yfSym,
      };
    } catch (e) {
      lastErr = String(e && e.message || e).slice(0, 120);
    }
  }
  return { __error: lastErr || "조회 실패" };
}

async function buildExtras(items, force = false) {
  const targets = [];
  const seen = new Set();
  for (const it of items.slice(0, MAX_WATCH)) {
    const sym = String((it && it.sym) || "").trim();
    const key = sym.toUpperCase();
    if (!sym || seen.has(key)) continue;
    // 국내 종목 코드는 유니버스 시세로 받는 값이라 Yahoo 조회를 건너뛴다
    if (String((it && it.kind) || "").includes("한국") || /^\d{6}[0-9A-Za-z]?$/.test(sym)) continue;
    seen.add(key);
    targets.push({ sym, ckey: "kospi:y:" + key });
  }
  const results = {};
  const failed = [];
  const todo = [];
  for (const t of targets) {
    const cached = memGet(t.ckey);
    if (cached && !force && Date.now() - cached.t < STOCK_TTL * 1000) {
      results[t.sym] = cached.v;
    } else {
      todo.push(t);
    }
  }
  if (todo.length) {
    // 네이버·트뷰 호출과 합쳐도 서브리퀘스트 50개를 넘지 않게 작은 묶음으로
    const queue = todo.slice();
    const worker = async () => {
      while (queue.length) {
        const t = queue.shift();
        let row = null;
        try { row = await yahooQuote(t.sym); } catch (e) { row = null; }
        if (row && !row.__error) {
          results[t.sym] = row;
          memSet(t.ckey, { t: Date.now(), v: row }, STOCK_TTL);
        } else {
          const cached = memGet(t.ckey);
          if (cached) {
            const r = { ...cached.v, st: 1 };
            results[t.sym] = r;
            failed.push({ sym: t.sym, cached: true });
          } else {
            failed.push({ sym: t.sym, cached: false });
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, todo.length) }, worker));
  }
  return { results, failed };
}

async function extrasFromRequest(context) {
  const url = new URL(context.request.url);
  let items = parseQ(url.searchParams.get("q") || url.searchParams.get("syms") || "");
  if (items.length) return items;
  if (context.request.method === "POST") {
    try {
      const data = (await context.request.json()) || {};
      if (typeof data.q === "string") {
        items = parseQ(data.q);
        if (items.length) return items;
      }
      if (Array.isArray(data.items)) {
        for (const row of data.items) {
          if (row && typeof row === "object" && row.sym) {
            items.push({ sym: String(row.sym), kind: String(row.kind || "") });
          }
        }
      }
    } catch (e) {}
  }
  return items;
}

export async function handlePrices(context, forceRefresh = false) {
  const url = new URL(context.request.url);
  const force = forceRefresh || ["1", "true", "yes"].includes(url.searchParams.get("force") || "");
  const keys = keysFromRequest(context);
  // 무료 플랜은 요청당 서브리퀘스트 50개 제한 — 네이버·트뤼 호출을 빼고 남는 만큼만 해외 관심종목 조회
  const baseCalls = keys.length
    ? Math.ceil(keys.length / NAVER_BATCH) + 2
    : 19 + (memGet("kospi:uni") ? 0 : 27);
  const maxExtras = Math.max(0, Math.min(12, 46 - baseCalls));
  const extrasItems = (await extrasFromRequest(context)).slice(0, maxExtras);
  const payload = keys.length
    ? await slicePayload(keys, null, force)
    : await boardPayload(force, null);
  if (!payload) return null;
  if (extrasItems.length) {
    const { results, failed } = await buildExtras(extrasItems, force);
    payload.x = results;
    payload.failed = failed;
  }
  if (!keys.length && force && payload.u && payload.u.length) {
    const snap = JSON.parse(JSON.stringify(payload));
    fitLoad(snap);
    memSet("kospi:snap", snap, SNAPSHOT_TTL);
  } else if (!keys.length && payload.u && payload.u.length) {
    // 전체 스냅샷을 갱신해 둔다 (다음 /api/load 가 바로 쓸 수 있게)
    const snap = JSON.parse(JSON.stringify(payload));
    fitLoad(snap);
    memSet("kospi:snap", snap, SNAPSHOT_TTL);
  }
  return payload;
}

// ---------------------------------------------------------------------------
// 종목별 뉴스 — 네이버 증권 → 구글 뉴스 보강
// ---------------------------------------------------------------------------
function nameIndex(rows) {
  const out = {};
  for (const r of rows) { out[r[1]] = r[0]; out[r[0]] = r[0]; }
  Object.assign(out, {
    "네이버": "035420", "NAVER": "035420", "다음카카오": "035720",
    "엘지전자": "066570", "LG전자": "066570",
    "에스케이하이닉스": "000660", "SK하이닉스": "000660", "삼전": "005930",
    "포스코": "005490", "POSCO": "005490", "현대자동차": "005380",
    "기업은행": "024110", "아이비케이": "024110", "카카오뱅크": "323410",
    "삼성바이오": "207940", "셀트리온제약": "068760", "에코프로": "086520",
    "알테오젠": "196170", "레인보우로보틱스": "277810", "에코프로비엠": "247540",
  });
  return out;
}

function resolveKr(raw, rows) {
  let text = String(raw || "").trim();
  const m = /^(?:KRX|KOSPI)\s*:\s*(.+)$/i.exec(text);
  if (m) text = m[1].trim();
  text = text.replace(/\.(KS|KQ)$/i, "").trim();
  const names = nameIndex(rows);
  let code = names[text] || names[text.toUpperCase()];
  if (!code) {
    for (const r of rows) { if (text && String(r[1]).includes(text)) { code = r[0]; break; } }
  }
  if (!code) return null;
  for (const r of rows) {
    if (r[0] === code) return { ckey: code, name: r[1], ticker: code, mk: "kr", code };
  }
  return { ckey: code, name: text, ticker: code, mk: "kr", code };
}

async function newsTarget(context) {
  const url = new URL(context.request.url);
  const key = (url.searchParams.get("key") || "").trim();
  const sym = (url.searchParams.get("sym") || "").trim();
  const name = (url.searchParams.get("name") || "").trim();
  const uni = await universe();
  const rows = uni.rows || [];
  const hit = key ? rows.find((r) => r[0] === key.toUpperCase()) : null;
  if (hit) return { ckey: hit[0], name: hit[1], ticker: hit[0], mk: "kr", code: hit[0] };
  const raw = name || sym || key;
  if (!raw) return { ckey: "MARKET", name: "코스피", ticker: "KOSPI", mk: "kr", code: null, market: true };  // 시장 전체 최근 뉴스
  const kr = resolveKr(raw, rows);
  if (kr) return kr;
  return { ckey: "y:" + raw.toUpperCase(), name: name || raw, ticker: raw, mk: "us", code: null };
}

async function newsNaverKr(code) {
  const j = await fetchJson("https://m.stock.naver.com/api/news/stock/" + encodeURIComponent(code) + "?pageSize=30&page=1", { headers: NEWS_HEADERS }, 3500);
  const rows = [];
  if (!Array.isArray(j)) return rows;
  for (const group of j) {
    if (!group || typeof group !== "object") continue;
    for (const it of group.items || []) {
      const title = cleanText(it.titleFull || it.title);
      if (!title) continue;
      rows.push({
        t: title,
        p: cleanText(it.officeName, 24),
        at: compactTime(it.datetime),
        s: cleanText(it.body, 200),
        u: String(it.mobileNewsUrl || "").trim(),
      });
    }
  }
  return rows;
}

async function newsFetch(target) {
  const name = target.name || target.ticker || "";
  let rows = [];
  let src = "";
  if (target.market) {
    // 시장 전체 최근 뉴스: 시총 상위 3종목의 네이버 뉴스를 합쳐 최신순으로
    let mrows = [];
    try {
      const uni = await universe();
      const groups = await Promise.all((uni.rows || []).slice(0, 3).map((r) => newsNaverKr(r[0]).catch(() => [])));
      for (const g of groups) mrows = mrows.concat(g);
    } catch (e) {}
    return { items: newsFinish(mrows), src: mrows.length ? "naver" : "none" };
  }
  if (target.code) {
    try {
      rows = await newsNaverKr(target.code);
      src = "naver";
    } catch (e) { rows = []; }
  }
  if (newsFinish(rows).length < 3 || newsFreshCount(rows) < 4) {
    for (const query of [name + " 주가", name]) {
      if (newsFreshCount(rows) >= 4 && newsFinish(rows).length >= 5) break;
      try {
        const extra = await newsGoogle(query, false, 3500);
        if (extra.length) {
          rows = rows.concat(extra);
          src = src ? src + "+google" : "google";
        }
      } catch (e) {}
    }
  }
  return { items: newsFinish(rows), src: src || "none" };
}

export async function handleNews(context) {
  const target = await newsTarget(context);
  if (!target) return { schema: NEWS_SCHEMA, items: [], error: "종목을 찾지 못했어요" };
  const ckey = "kospi:news:" + target.ckey;
  const cached = memGet(ckey);
  if (cached && Date.now() - cached.t < NEWS_TTL * 1000) {
    return { ...cached.v, cached: true, stale: false, age: Math.floor((Date.now() - cached.t) / 1000) };
  }
  const started = Date.now();
  try {
    const { items, src } = await newsFetch(target);
    const first = items[0] ? items[0].at : "";
    const payload = {
      schema: NEWS_SCHEMA, key: target.ticker, name: target.name, mk: target.mk, src,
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
  const uni = await universe();
  return { ok: true, version: SCHEMA_VERSION, schema: SCHEMA, universe: (uni.rows || []).length };
}

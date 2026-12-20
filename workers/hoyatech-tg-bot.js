// Cloudflare Worker: hoyatech-tg-bot
// 텔레그램 봇(@Th_techbot) 4대 마켓 알림 · 버튼/명령 응답 · 1시간 정기 브리핑
//
// - Cron "*/5 * * * *" : 업비트 급등(+10%↑)/급락(-7%↓) + 주요 뉴스 RSS 새 항목 알림
// - Cron "0 * * * *"   : 4대 마켓(업비트·바이낸스·코스피·나스닥) 1시간 정기 브리핑 + 인라인 버튼
// - POST /webhook      : 텔레그램 Webhook (버튼 callback_data "mkt:*" · 명령 /upbit /binance /kospi /nasdaq /all)
// - GET  /health       : {"ok":true,"worker":"hoyatech-tg-bot","kv":true}
//
// 바인딩: KV USER_DATA (hoyatech-user-data) — 알림 상태 키 "tg_watch_state"
// 시크릿: TELEGRAM_BOT_TOKEN (Cloudflare Worker secret)
// 소스에는 토큰/개인정보를 넣지 않는다.

const API_BASE = "https://hoyatech.pages.dev";
const DEFAULT_CHAT_ID = "8204847735";
// 알림·브리핑을 보내는 방: 1:1 개인 봇방 + 쓰테크 채널
// (-1005693706312 가 채널/그룹이라 실패할 수 있으므로 방마다 따로 시도하고 오류는 삼킨다)
const TARGET_CHAT_IDS = ["8204847735", "-1005693706312"];
const WATCH_KEY = "tg_watch_state";

const SURGE_PCT = 10.0;
const DROP_PCT = -7.0;

const NEWS_RSS = [
  "https://news.google.com/rss/search?q=%EB%B9%84%ED%8A%B8%EC%BD%94%EC%9D%B8+%EC%86%8D%EB%B3%B4+OR+%EA%B8%89%EB%93%B1+OR+%EA%B8%89%EB%9D%BD&hl=ko&gl=KR&ceid=KR:ko",
  "https://news.google.com/rss/search?q=%EC%BD%94%EC%8A%A4%ED%94%BC+OR+%EB%82%98%EC%8A%A4%EB%8B%A5+%EA%B8%89%EB%93%B1+OR+%EA%B8%89%EB%9D%BD+OR+%EA%B8%88%EB%A6%AC&hl=ko&gl=KR&ceid=KR:ko",
];

// Google News RSS는 Cloudflare 출구 IP에서 차단("Sorry…" HTML)된다.
// Google 피드가 비어 있으면 아래 국내 속보 RSS에서 시장·급등락 키워드가 맞는 기사만 골라 알림에 쓴다.
const NEWS_RSS_FALLBACK = [
  "https://www.yna.co.kr/rss/market.xml",
  "https://www.yna.co.kr/rss/economy.xml",
  "https://www.mk.co.kr/rss/40300001/",
];
const NEWS_MARKET_RE = /비트코인|이더리움|가상자산|가상화폐|코인|알트코인|코스피|코스닥|나스닥|다우|S&P|뉴욕증시|미 증시|국내증시|증시|환율|원달러|한국은행|연준|물가|기준금리|국채|채권/;
const NEWS_MOVE_RE = /급등|급락|폭등|폭락|속보|패닉|급반등|급추락|돌파|최고치|최저치|마감|사상 최대|사상 최저|급변|요동|출렁/; 

const BUTTON_ROWS = [
  [
    { text: "🇰🇷 업비트", callback_data: "mkt:upbit" },
    { text: "🌐 바이낸스", callback_data: "mkt:binance" },
  ],
  [
    { text: "📈 코스피", callback_data: "mkt:kospi" },
    { text: "🇺🇸 나스닥", callback_data: "mkt:nasdaq" },
  ],
  [{ text: "📊 전체", callback_data: "mkt:all" }],
];

const COMMANDS = {
  "/upbit": "upbit",
  "/binance": "binance",
  "/kospi": "kospi",
  "/nasdaq": "nasdaq",
  "/all": "all",
};

// ---------------------------------------------------------------------------
// 공통 유틸
// ---------------------------------------------------------------------------
function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function esc(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escAttr(v) {
  return esc(v).replace(/"/g, "&quot;");
}

function withCommas(x) {
  const s = String(x);
  const neg = s.startsWith("-");
  const t = neg ? s.slice(1) : s;
  const parts = t.split(".");
  const ip = (parts[0] || "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const dp = parts.length > 1 ? "." + parts[1] : "";
  return (neg ? "-" : "") + ip + dp;
}

function pct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "-";
  return (n > 0 ? "+" : "") + n.toFixed(2) + "%";
}

function ratio(part, total) {
  if (!total) return "0%";
  return Math.round((part / total) * 100) + "%";
}

function fmtPrice(p) {
  const n = Number(p);
  if (!Number.isFinite(n)) return "-";
  if (n >= 1000) return withCommas(Math.round(n));
  if (n >= 1) return withCommas(String(Math.round(n * 100) / 100));
  if (n >= 0.01) return String(Number(n.toFixed(4)));
  return String(Number(n.toPrecision(3)));
}

function fmtUsdPrice(p) {
  const n = Number(p);
  if (!Number.isFinite(n)) return "-";
  if (n >= 1) return "$" + withCommas(String(n >= 1000 ? Math.round(n) : Math.round(n * 100) / 100));
  if (n >= 0.01) return "$" + String(Number(n.toFixed(4)));
  return "$" + String(Number(n.toPrecision(3)));
}

function fmtKrw(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return "-";
  if (n >= 1e12) return (n / 1e12).toFixed(2) + "조원";
  if (n >= 1e8) return (n / 1e8).toFixed(1) + "억원";
  if (n >= 1e4) return Math.round(n / 1e4) + "만원";
  return Math.round(n) + "원";
}

// 코스피 거래대금·시총은 이미 '억원' 단위
function fmtEok(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return "-";
  if (n >= 10000) return (n / 10000).toFixed(1) + "조원";
  return Math.round(n) + "억원";
}

function fmtUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return "-";
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  return "$" + n.toFixed(2);
}

function kstNow() {
  const iso = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
  return { date: iso.slice(0, 10), hm: iso.slice(11, 16), hour: iso.slice(11, 13) };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { Accept: "application/json, text/plain, */*", "User-Agent": "Mozilla/5.0 (compatible; hoyatech-tg-bot/1.0)" },
    });
    if (!res.ok) throw new Error("HTTP " + res.status + " " + url);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function loadMarket(mkt) {
  try {
    return await fetchJson(API_BASE + "/" + mkt + "/api/load", 15000);
  } catch (e) {
    return null;
  }
}

async function fetchKospiIndex() {
  try {
    const j = await fetchJson("https://polling.finance.naver.com/api/realtime/domestic/index/KOSPI", 6000);
    const row = j && j.datas && j.datas[0];
    if (!row) return null;
    const price = num(row.closePriceRaw);
    const chg = num(row.fluctuationsRatioRaw);
    if (price === null) return null;
    return { price, chg: chg === null ? 0 : chg };
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 텔레그램 Bot API
// ---------------------------------------------------------------------------
async function tgApi(env, method, payload) {
  const token = env && env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN secret is not set");
  const res = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload || {}),
  });
  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    data = null;
  }
  if (!res.ok || !data || data.ok === false) {
    const desc = data && data.description ? data.description : "HTTP " + res.status;
    throw new Error("Telegram " + method + " failed: " + desc);
  }
  return data;
}

async function sendTelegram(env, chatId, html, replyMarkup) {
  const text = html.length > 4050 ? html.slice(0, 4000) + "\n…" : html;
  const payload = {
    chat_id: chatId || DEFAULT_CHAT_ID,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgApi(env, "sendMessage", payload);
}

// 여러 방(1:1 + 채널)에 같은 메시지를 보낸다. 한 방이 실패해도 나머지는 계속 보낸다.
async function broadcast(env, html, replyMarkup, kind) {
  const results = [];
  for (const chatId of TARGET_CHAT_IDS) {
    try {
      await sendTelegram(env, chatId, html, replyMarkup);
      results.push({ chatId, ok: true });
    } catch (e) {
      const err = String((e && e.message) || e);
      console.error("broadcast failed chat=" + chatId + ": " + err);
      results.push({ chatId, ok: false, error: err });
    }
  }
  try {
    if (env && env.USER_DATA) {
      await env.USER_DATA.put(
        "tg_last_broadcast",
        JSON.stringify({ at: new Date().toISOString(), kind: kind || "", results })
      );
    }
  } catch (e) {
    /* 기록 실패는 무시 */
  }
  return results;
}

// ---------------------------------------------------------------------------
// 4대 마켓 요약 모델
// ---------------------------------------------------------------------------
function upbitModel(d) {
  if (!d || !Array.isArray(d.u)) return null;
  const q = d.q || {};
  const rows = [];
  for (const r of d.u) {
    const a = q[r[0]];
    if (!a) continue;
    const price = num(a[0]);
    const chg = num(a[1]);
    if (price === null || chg === null) continue;
    rows.push({ sym: r[0], name: r[1] || r[0], price, chg, turn: num(a[5]) || 0 });
  }
  if (!rows.length) return null;
  const s = d.summary || {};
  const total = rows.length;
  const up = s.up != null ? s.up : rows.filter((x) => x.chg > 0).length;
  const down = s.down != null ? s.down : rows.filter((x) => x.chg < 0).length;
  const flat = s.flat != null ? s.flat : rows.filter((x) => x.chg === 0).length;
  const avg = s.avg != null ? s.avg : rows.reduce((acc, x) => acc + x.chg, 0) / total;
  const fx = num(d.usdkrw != null ? d.usdkrw : d.fx && d.fx.USDKRW);
  const extra = [];
  if (s.kimp != null) extra.push("김프 " + pct(s.kimp));
  if (fx != null) extra.push("환율 " + withCommas(fx.toFixed(2)) + "원");
  if (s.best != null && s.worst != null) extra.push("최고 " + pct(s.best) + " · 최저 " + pct(s.worst));
  return {
    icon: "🇰🇷", name: "업비트", total, up, down, flat, avg, extra,
    rows,
    priceFn: (r) => fmtPrice(r.price) + "원",
    turnFn: fmtKrw,
  };
}

function binanceModel(d) {
  if (!d || !Array.isArray(d.u)) return null;
  const q = d.q || {};
  const rows = [];
  for (const r of d.u) {
    const key = r[0];
    const a = q[key];
    if (!a) continue;
    const price = num(a[0]);
    const chg = num(a[1]);
    if (price === null || chg === null) continue;
    rows.push({
      sym: String(key).replace(/USDT\.P$/, ""),
      name: r[1] || key,
      price,
      chg,
      turn: num(a[4]) || 0,
    });
  }
  if (!rows.length) return null;
  const total = rows.length;
  const up = rows.filter((x) => x.chg > 0).length;
  const down = rows.filter((x) => x.chg < 0).length;
  const flat = rows.filter((x) => x.chg === 0).length;
  const avg = rows.reduce((acc, x) => acc + x.chg, 0) / total;
  const extra = [];
  if (d.usdkrw != null) extra.push("환율 " + withCommas(Number(d.usdkrw).toFixed(2)) + "원");
  return {
    icon: "🌐", name: "바이낸스", total, up, down, flat, avg, extra,
    rows,
    priceFn: (r) => fmtUsdPrice(r.price),
    turnFn: fmtUsd,
  };
}

function kospiModel(d, idx) {
  if (!d || !d.q) return null;
  const names = {};
  for (const r of d.u || []) names[r[0]] = r[1] || r[0];
  const rows = [];
  for (const code of Object.keys(d.q)) {
    const a = d.q[code];
    if (!a) continue;
    const price = num(a[0]);
    const chg = num(a[1]);
    if (price === null || chg === null) continue;
    rows.push({ sym: code, name: names[code] || code, price, chg, turn: num(a[5]) || 0 });
  }
  if (!rows.length) return null;
  const total = rows.length;
  const up = rows.filter((x) => x.chg > 0).length;
  const down = rows.filter((x) => x.chg < 0).length;
  const flat = rows.filter((x) => x.chg === 0).length;
  const avg = rows.reduce((acc, x) => acc + x.chg, 0) / total;
  const extra = [];
  const indexLine = idx ? "코스피 지수 " + withCommas(idx.price.toFixed(2)) + " (" + pct(idx.chg) + ")" : null;
  return {
    icon: "📈", name: "코스피", total, up, down, flat, avg, extra, indexLine,
    rows,
    priceFn: (r) => fmtPrice(r.price) + "원",
    turnFn: fmtEok,
  };
}

function nasdaqModel(d) {
  if (!d || !d.quotes) return null;
  const quotes = d.quotes;
  const keys = Array.isArray(d.keys) && d.keys.length ? d.keys : Object.keys(quotes);
  const rows = [];
  for (const sym of keys) {
    const x = quotes[sym];
    if (!x) continue;
    const chg = num(x.chg);
    const price = num(x.price);
    if (chg === null || price === null) continue;
    rows.push({ sym, name: x.name || sym, price, chg, turn: num(x.turn) || 0 });
  }
  if (!rows.length) return null;
  const st = d.stats || {};
  const total = st.total != null ? st.total : rows.length;
  const up = st.up != null ? st.up : rows.filter((x) => x.chg > 0).length;
  const down = st.down != null ? st.down : rows.filter((x) => x.chg < 0).length;
  const flat = st.flat != null ? st.flat : rows.filter((x) => x.chg === 0).length;
  const avg = st.avg != null ? st.avg : rows.reduce((acc, x) => acc + x.chg, 0) / rows.length;
  const ix = d.index || null;
  const indexLine = ix && ix.price != null
    ? "NASDAQ 100 " + withCommas(Number(ix.price).toFixed(2)) + " (" + pct(ix.chg) + ")"
    : null;
  return {
    icon: "🇺🇸", name: "나스닥", total, up, down, flat, avg, extra: [], indexLine,
    rows,
    priceFn: (r) => fmtUsdPrice(r.price),
    turnFn: fmtUsd,
  };
}

function renderCounts(m) {
  return (
    "상승 " + withCommas(m.up) + " (" + ratio(m.up, m.total) + ") · 보합 " + withCommas(m.flat) +
    " · 하락 " + withCommas(m.down) + " (" + ratio(m.down, m.total) + ")"
  );
}

function renderMeta(m) {
  const parts = [];
  if (m.avg != null) parts.push("평균 " + pct(m.avg));
  for (const e of m.extra || []) parts.push(e);
  return parts.join(" · ");
}

function renderTop(rows, n, priceFn) {
  const top = rows.slice().sort((a, b) => b.chg - a.chg).slice(0, n);
  return top.map((r, i) => (i + 1) + ". <b>" + esc(r.name) + "</b> " + pct(r.chg) + " · " + priceFn(r)).join("\n");
}

function renderTurnover(rows, n, turnFn) {
  const top = rows.slice().sort((a, b) => b.turn - a.turn).slice(0, n);
  return top.map((r, i) => (i + 1) + ". <b>" + esc(r.name) + "</b> " + turnFn(r.turn)).join("\n");
}

// 1시간 정기 브리핑용 (간단: 집계 + TOP 3 상승)
function briefingSection(m) {
  if (!m) return "⚠️ 데이터를 불러오지 못했어요";
  const lines = [];
  lines.push(m.icon + " <b>" + m.name + "</b> · " + withCommas(m.total) + "종목");
  if (m.indexLine) lines.push(m.indexLine);
  lines.push(renderCounts(m));
  const meta = renderMeta(m);
  if (meta) lines.push(meta);
  lines.push("🚀 상승 TOP 3");
  lines.push(renderTop(m.rows, 3, m.priceFn));
  return lines.join("\n");
}

// 버튼·명령 응답용 (자세히: 집계 + 상승률 TOP 5 + 거래대금 TOP 5)
function detailSection(m) {
  if (!m) return "⚠️ 데이터를 불러오지 못했어요";
  const lines = [];
  lines.push(m.icon + " <b>" + m.name + "</b> · " + withCommas(m.total) + "종목");
  if (m.indexLine) lines.push(m.indexLine);
  lines.push(renderCounts(m));
  const meta = renderMeta(m);
  if (meta) lines.push(meta);
  lines.push("🚀 <b>상승률 TOP 5</b>");
  lines.push(renderTop(m.rows, 5, m.priceFn));
  lines.push("💰 <b>거래대금 TOP 5</b>");
  lines.push(renderTurnover(m.rows, 5, m.turnFn));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 1시간 정기 브리핑 (cron: 0 * * * *)
// ---------------------------------------------------------------------------
async function runHourly(env) {
  const [upbit, binance, kospi, nasdaq, kospiIdx] = await Promise.all([
    loadMarket("upbit"),
    loadMarket("binance"),
    loadMarket("kospi"),
    loadMarket("nasdaq"),
    fetchKospiIndex(),
  ]);

  const models = [
    upbitModel(upbit),
    binanceModel(binance),
    kospiModel(kospi, kospiIdx),
    nasdaqModel(nasdaq),
  ];

  const now = kstNow();
  const head = [
    "📊 <b>4대 마켓 정기 브리핑</b>",
    "🕗 " + now.date + " " + now.hm + " KST",
  ].join("\n");

  const body = models.map(briefingSection).join("\n\n");
  const text = head + "\n\n" + body + "\n\n🕐 " + now.hm + " KST 기준";

  await broadcast(env, text, { inline_keyboard: BUTTON_ROWS }, "hourly");
}

// ---------------------------------------------------------------------------
// 5분 급등락·뉴스 알림 (cron: */5 * * * *)
// ---------------------------------------------------------------------------
async function fetchRssItems(url, limit = 5) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        Accept: "application/rss+xml, application/xml, text/xml, application/json, */*",
        "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
      },
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const out = [];
    const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = itemRe.exec(xml)) && out.length < limit) {
      const body = m[1];
      const title = pickTag(body, "title");
      const link = pickTag(body, "link");
      const pub = pickTag(body, "pubDate");
      if (title && link) out.push({ title: decodeEntities(title), link: decodeEntities(link), pub });
    }
    return out;
  } catch (e) {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function pickTag(xml, tag) {
  const m = new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)<\\/" + tag + ">", "i").exec(xml);
  if (!m) return "";
  let s = m[1].trim();
  const cd = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(s);
  if (cd) s = cd[1].trim();
  return s;
}

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(Number(d)); } catch (e) { return _; }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return _; }
    })
    .replace(/&amp;/g, "&");
}

async function runWatch(env) {
  const kv = env && env.USER_DATA;
  let prev = {};
  if (kv) {
    try {
      const raw = await kv.get(WATCH_KEY);
      if (raw) prev = JSON.parse(raw) || {};
    } catch (e) {
      prev = {};
    }
  }

  // 1) 업비트 KRW 티커
  const surges = {};
  const drops = {};
  try {
    const markets = await fetchJson("https://api.upbit.com/v1/market/all?isDetails=false", 10000);
    const krwMarkets = (markets || [])
      .filter((m) => m && typeof m.market === "string" && m.market.startsWith("KRW-"))
      .map((m) => m.market);
    const tickers = [];
    for (let i = 0; i < krwMarkets.length; i += 100) {
      const chunk = krwMarkets.slice(i, i + 100).join(",");
      try {
        const part = await fetchJson("https://api.upbit.com/v1/ticker?markets=" + chunk, 10000);
        if (Array.isArray(part)) for (const t of part) tickers.push(t);
      } catch (e) {
        /* 한 청크 실패는 건너뜀 */
      }
    }
    for (const t of tickers) {
      const mkt = t.market || "";
      const rate = num(t.signed_change_rate);
      const price = num(t.trade_price);
      if (!mkt || rate === null || price === null) continue;
      const rPct = Math.round(rate * 100 * 100) / 100;
      const sym = mkt.replace("KRW-", "");
      const turn = num(t.acc_trade_price_24h) || 0;
      const item = { price, pct: rPct, vol_eok: Math.round((turn / 1e8) * 10) / 10 };
      if (rPct >= SURGE_PCT) surges[sym] = item;
      else if (rPct <= DROP_PCT) drops[sym] = item;
    }
  } catch (e) {
    /* 업비트 조회 실패 시에도 뉴스는 처리 */
  }

  // 2) Google News RSS (코인 + 주식 속보) — 비어 있으면 국내 속보 RSS로 대체
  const googleNews = (await Promise.all(NEWS_RSS.map((u) => fetchRssItems(u, 5)))).flat();
  let fetchedNews = googleNews;
  if (!fetchedNews.length) {
    const fbItems = (await Promise.all(NEWS_RSS_FALLBACK.map((u) => fetchRssItems(u, 60)))).flat();
    const seenTitles = new Set();
    fetchedNews = fbItems.filter((n) => {
      if (!NEWS_MARKET_RE.test(n.title) || !NEWS_MOVE_RE.test(n.title)) return false;
      if (seenTitles.has(n.title)) return false;
      seenTitles.add(n.title);
      return true;
    }).slice(0, 10);
  }
  console.log("tg-bot news: google=" + googleNews.length + " used=" + fetchedNews.length);

  const prevSurges = new Set(Array.isArray(prev.alerted_surges) ? prev.alerted_surges : []);
  const prevDrops = new Set(Array.isArray(prev.alerted_drops) ? prev.alerted_drops : []);
  const prevNews = new Set(Array.isArray(prev.alerted_news) ? prev.alerted_news : []);

  const newSurges = Object.keys(surges).filter((k) => !prevSurges.has(k));
  const newDrops = Object.keys(drops).filter((k) => !prevDrops.has(k));

  const seen = new Set(prevNews);
  const newNews = [];
  for (const n of fetchedNews) {
    if (!seen.has(n.title)) {
      seen.add(n.title);
      newNews.push(n);
    }
  }
  const newsToSend = newNews.slice(0, 3);

  const nextState = {
    updated_at: new Date().toISOString(),
    alerted_surges: Object.keys(surges).sort(),
    alerted_drops: Object.keys(drops).sort(),
    alerted_news: Array.from(seen).slice(-100),
  };
  if (kv) {
    try {
      await kv.put(WATCH_KEY, JSON.stringify(nextState));
    } catch (e) {
      /* 상태 저장 실패 */
    }
  }

  if (!newSurges.length && !newDrops.length && !newsToSend.length) return;

  const lines = ["🔔 <b>업비트 급등락 · 주요 뉴스 알림</b>"];
  if (newSurges.length) {
    lines.push("", "🚀 <b>급등 (+10%↑)</b>");
    for (const sym of newSurges.slice(0, 12)) {
      const it = surges[sym];
      lines.push(
        "• <b>" + esc(sym) + "</b> " + pct(it.pct) + " · " + fmtPrice(it.price) +
        "원 · 거래대금 " + fmtKrw(it.vol_eok * 1e8)
      );
    }
    if (newSurges.length > 12) lines.push("… 외 " + (newSurges.length - 12) + "개");
  }
  if (newDrops.length) {
    lines.push("", "📉 <b>급락 (-7%↓)</b>");
    for (const sym of newDrops.slice(0, 12)) {
      const it = drops[sym];
      lines.push(
        "• <b>" + esc(sym) + "</b> " + pct(it.pct) + " · " + fmtPrice(it.price) +
        "원 · 거래대금 " + fmtKrw(it.vol_eok * 1e8)
      );
    }
    if (newDrops.length > 12) lines.push("… 외 " + (newDrops.length - 12) + "개");
  }
  if (newsToSend.length) {
    lines.push("", "📰 <b>주요 뉴스</b>");
    for (const n of newsToSend) {
      lines.push('• <a href="' + escAttr(n.link) + '">' + esc(n.title) + "</a>");
    }
  }

  await broadcast(env, lines.join("\n"), null, "watch");
}

// ---------------------------------------------------------------------------
// 웹훅: 버튼(callback_query) · 명령(/upbit 등)
// ---------------------------------------------------------------------------
async function replyMarket(env, chatId, mkt) {
  const valid = ["upbit", "binance", "kospi", "nasdaq", "all"];
  if (!valid.includes(mkt)) return;
  const wantAll = mkt === "all";

  const [upbit, binance, kospi, nasdaq, kospiIdx] = await Promise.all([
    wantAll || mkt === "upbit" ? loadMarket("upbit") : Promise.resolve(null),
    wantAll || mkt === "binance" ? loadMarket("binance") : Promise.resolve(null),
    wantAll || mkt === "kospi" ? loadMarket("kospi") : Promise.resolve(null),
    wantAll || mkt === "nasdaq" ? loadMarket("nasdaq") : Promise.resolve(null),
    wantAll || mkt === "kospi" ? fetchKospiIndex() : Promise.resolve(null),
  ]);

  const models = {
    upbit: upbitModel(upbit),
    binance: binanceModel(binance),
    kospi: kospiModel(kospi, kospiIdx),
    nasdaq: nasdaqModel(nasdaq),
  };

  const now = kstNow();
  let text;
  if (wantAll) {
    text = "📊 <b>4대 마켓 실시간 시세</b>\n\n" +
      [models.upbit, models.binance, models.kospi, models.nasdaq].map(detailSection).join("\n\n");
  } else {
    text = "📊 <b>실시간 시세</b>\n\n" + detailSection(models[mkt]);
  }
  text += "\n\n🕐 " + now.hm + " KST 기준";

  await sendTelegram(env, chatId, text, { inline_keyboard: BUTTON_ROWS });
}

async function processUpdate(env, update) {
  if (!update || typeof update !== "object") return;

  const cb = update.callback_query;
  if (cb) {
    const data = String(cb.data || "");
    if (data.startsWith("mkt:")) {
      const mkt = data.slice(4).toLowerCase();
      const chatId = (cb.message && cb.message.chat && cb.message.chat.id) || DEFAULT_CHAT_ID;
      try {
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cb.id });
      } catch (e) {
        /* 로딩 표시 해제 실패는 무시 */
      }
      await replyMarket(env, chatId, mkt);
    }
    return;
  }

  const msg = update.message || update.channel_post;
  if (!msg) return;
  const text = String(msg.text || "").trim();
  if (!text.startsWith("/")) return;
  const cmd = text.split(/\s+/)[0].split("@")[0].toLowerCase();
  const chatId = (msg.chat && msg.chat.id) || DEFAULT_CHAT_ID;

  if (COMMANDS[cmd]) {
    await replyMarket(env, chatId, COMMANDS[cmd]);
  } else if (cmd === "/start" || cmd === "/help") {
    await sendTelegram(
      env,
      chatId,
      "🤖 <b>@Th_techbot</b> 4대 마켓 알림 봇\n\n/upbit · /binance · /kospi · /nasdaq · /all\n아래 버튼을 눌러도 바로 시세를 보내 드려요.",
      { inline_keyboard: BUTTON_ROWS }
    );
  }
}

// ---------------------------------------------------------------------------
// Worker entry
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true, worker: "hoyatech-tg-bot", kv: Boolean(env && env.USER_DATA) });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      let update = null;
      try {
        update = await request.json();
      } catch (e) {
        update = null;
      }
      // 수동 점검용: /webhook?sync=1 로 부르면 처리가 끝날 때까지 기다렸다가 결과를 돌려준다.
      if (url.searchParams.get("sync") === "1") {
        try {
          await processUpdate(env, update);
          return jsonResponse({ ok: true, processed: true });
        } catch (e) {
          return jsonResponse({ ok: false, error: String((e && e.message) || e) }, 500);
        }
      }
      if (update && ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(
          processUpdate(env, update).catch((e) => console.error("webhook error:", e && e.stack ? e.stack : e))
        );
      }
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "")) {
      return jsonResponse({ ok: true, worker: "hoyatech-tg-bot" });
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    const cron = event && event.cron ? String(event.cron) : "";
    let job;
    if (cron === "0 * * * *") job = runHourly(env);
    else if (cron === "*/5 * * * *") job = runWatch(env);
    else job = runWatch(env);

    const guarded = job.catch((e) => console.error("cron error:", e && e.stack ? e.stack : e));
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(guarded);
    else await guarded;
  },
};

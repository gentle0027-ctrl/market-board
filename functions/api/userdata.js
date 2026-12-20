// Cloudflare Pages Function: /api/userdata
//
// 4대 마켓 로그인(닉네임 + 4자리 PIN 해시) 검증과 사용자별 관심종목·매매일지 JSON을
// KV 바인딩 USER_DATA 에 동기화한다.
//
// - KV 바인딩(env.USER_DATA)이 없으면 언제나 { ok: true, kv: false } 를 돌려준다.
//   → 클라이언트는 localStorage 사용자별 네임스페이스(ht_u_{userId}_...) 격리 모드로 오류 없이 동작.
// - KV 키: user:{userId}   (userId = sha256('ht_user:' + nickname.toLowerCase()).slice(0, 16))
// - 저장 JSON: { userId, nickname, pinHash, createdAt, updatedAt, watches:{...}, logs:{...} }
//
// POST body:
//   { action: 'login', nickname, pinHash }            → 계정 없으면 생성, 있으면 pinHash 일치 확인 후 데이터 반환
//   { action: 'get',   nickname, pinHash }            → pinHash 일치 확인 후 사용자 데이터 반환
//   { action: 'sync',  nickname, pinHash, data }      → pinHash 일치 확인 후 watches/logs JSON 저장

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS });
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: JSON_HEADERS });
}

function kvOf(context) {
  const env = (context && context.env) || {};
  const kv = env.USER_DATA;
  if (kv && typeof kv.get === "function" && typeof kv.put === "function") return kv;
  return null;
}

function normNickname(value) {
  let s = String(value == null ? "" : value).trim();
  try { if (s.normalize) s = s.normalize("NFC"); } catch (e) {}
  return s.slice(0, 20);
}

function validPinHash(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  const arr = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < arr.length; i++) out += (arr[i] < 16 ? "0" : "") + arr[i].toString(16);
  return out;
}

async function userIdFor(nickname) {
  const full = await sha256Hex("ht_user:" + nickname.toLowerCase());
  return full.slice(0, 16);
}

const DATA_KEY_RE = /^(ub|bn|fin|nq)_(watch|log)_[A-Za-z0-9._:-]{1,80}$/;

function cleanData(data) {
  const out = { watches: {}, logs: {} };
  if (!data || typeof data !== "object") return out;
  for (const group of ["watches", "logs"]) {
    const src = data[group];
    if (!src || typeof src !== "object") continue;
    let n = 0;
    for (const key of Object.keys(src)) {
      if (n >= 2000) break;
      if (!DATA_KEY_RE.test(key)) continue;
      const value = src[key];
      if (value === null || value === undefined) continue;
      let serialized;
      try { serialized = JSON.stringify(value); } catch (e) { continue; }
      if (!serialized || serialized.length > 8000) continue;
      out[group][key] = value;
      n++;
    }
  }
  return out;
}

function parseRecord(raw) {
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw);
    if (rec && typeof rec === "object" && rec.userId && typeof rec.pinHash === "string") return rec;
  } catch (e) {}
  return null;
}

export async function onRequestGet(context) {
  const kv = kvOf(context);
  if (!kv) return json({ ok: true, kv: false });
  return json({ ok: true, kv: true });
}

export async function onRequestPost(context) {
  const kv = kvOf(context);
  if (!kv) return json({ ok: true, kv: false });

  let body = null;
  try { body = await context.request.json(); } catch (e) { body = null; }
  if (!body || typeof body !== "object") {
    return json({ ok: false, kv: true, error: "잘못된 요청입니다" }, 400);
  }

  const action = String(body.action || "login");
  const nickname = normNickname(body.nickname);
  const pinHash = String(body.pinHash || "").toLowerCase();
  if (!nickname) return json({ ok: false, kv: true, error: "닉네임을 입력해 주세요" }, 400);
  if (!validPinHash(pinHash)) return json({ ok: false, kv: true, error: "비밀번호 형식이 올바르지 않습니다" }, 400);

  const userId = await userIdFor(nickname);
  const key = "user:" + userId;
  const now = new Date().toISOString();

  try {
    const existing = parseRecord(await kv.get(key));

    if (action === "login" || action === "get") {
      if (existing) {
        if (existing.pinHash !== pinHash) {
          return json({ ok: false, kv: true, error: "4자리 비밀번호가 일치하지 않습니다" }, 401);
        }
        const rec = {
          ...existing,
          nickname: existing.nickname || nickname,
          watches: existing.watches && typeof existing.watches === "object" ? existing.watches : {},
          logs: existing.logs && typeof existing.logs === "object" ? existing.logs : {},
        };
        if (action === "get") {
          return json({ ok: true, kv: true, found: true, userId, nickname: rec.nickname, data: { watches: rec.watches, logs: rec.logs } });
        }
        return json({
          ok: true, kv: true, found: true, created: false, userId, nickname: rec.nickname,
          data: { watches: rec.watches, logs: rec.logs },
          updatedAt: rec.updatedAt || rec.createdAt || now,
        });
      }
      if (action === "get") {
        return json({ ok: true, kv: true, found: false, userId, nickname, data: { watches: {}, logs: {} } });
      }
      const fresh = {
        userId, nickname, pinHash,
        createdAt: now, updatedAt: now,
        watches: {}, logs: {},
      };
      await kv.put(key, JSON.stringify(fresh));
      return json({
        ok: true, kv: true, found: true, created: true, userId, nickname,
        data: { watches: {}, logs: {} }, updatedAt: now,
      });
    }

    if (action === "sync") {
      if (existing && existing.pinHash !== pinHash) {
        return json({ ok: false, kv: true, error: "4자리 비밀번호가 일치하지 않습니다" }, 401);
      }
      const clean = cleanData(body.data);
      const rec = {
        userId,
        nickname: existing && existing.nickname ? existing.nickname : nickname,
        pinHash,
        createdAt: existing && existing.createdAt ? existing.createdAt : now,
        updatedAt: now,
        watches: clean.watches,
        logs: clean.logs,
      };
      await kv.put(key, JSON.stringify(rec));
      return json({
        ok: true, kv: true, userId, nickname: rec.nickname, updatedAt: now,
        counts: { watches: Object.keys(clean.watches).length, logs: Object.keys(clean.logs).length },
      });
    }

    return json({ ok: false, kv: true, error: "알 수 없는 요청입니다" }, 400);
  } catch (e) {
    return json({ ok: false, kv: true, error: "저장소 오류" }, 500);
  }
}

/* HTAuth — 4대 마켓(업비트·바이낸스·코스피·나스닥) 공용 로그인/사용자 데이터 격리 모듈
 *
 * - 로그인: 닉네임 + 4자리 숫자 PIN
 * - 해시: SHA-256(nickname.toLowerCase() + ':' + pin)  (Web Crypto 우선, 없으면 동일 결과의 순수 JS 폴백)
 * - userId: SHA-256('ht_user:' + nickname.toLowerCase()) 앞 16자리
 * - 세션: localStorage 'ht_session_v1' = { userId, nickname, pinHash, at }
 * - 계정 목록: localStorage 'ht_accounts_v1' = { [userId]: { userId, nickname, pinHash, createdAt } }
 * - 사용자별 데이터: localStorage 'ht_u_{userId}_{기존키}'  (ub_watch_, ub_log_, bn_watch_, bn_log_, fin_watch_, fin_log_, nq_watch_, nq_log_)
 * - 서버 동기화(선택): POST ../api/userdata → Cloudflare Pages Function (KV USER_DATA). KV 없으면 {ok:true,kv:false}.
 */
(function () {
  'use strict';
  if (window.HTAuth) return;

  var ACCOUNTS_KEY = 'ht_accounts_v1';
  var SESSION_KEY = 'ht_session_v1';
  var USER_PREFIX = 'ht_u_';
  var DATA_KEY_RE = /^(ub|bn|fin|nq)_(watch|log)_/;
  var listeners = [];
  var pending = null;
  var lockState = false;
  var session = null;
  var modalEl = null;
  var lastFocus = null;
  var syncTimer = null;
  var syncing = false;
  var kvAvailable = null;

  /* ───────────────────────── SHA-256 ───────────────────────── */
  var SHA_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);

  function utf8Bytes(str) {
    str = String(str == null ? '' : str);
    if (window.TextEncoder) return new TextEncoder().encode(str);
    var s = unescape(encodeURIComponent(str));
    var out = new Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

  /* crypto.subtle 이 없는 환경(비보안 HTTP 등)용 SHA-256 — Web Crypto 와 완전히 같은 결과 */
  function sha256Fallback(str) {
    var bytes = utf8Bytes(str);
    var l = bytes.length;
    var bitLen = l * 8;
    var paddedLen = (((l + 9) + 63) >> 6) << 6;
    var m = new Uint8Array(paddedLen);
    for (var i = 0; i < l; i++) m[i] = bytes[i];
    m[l] = 0x80;
    var hi = Math.floor(bitLen / 4294967296) >>> 0;
    var lo = bitLen >>> 0;
    m[paddedLen - 8] = (hi >>> 24) & 255;
    m[paddedLen - 7] = (hi >>> 16) & 255;
    m[paddedLen - 6] = (hi >>> 8) & 255;
    m[paddedLen - 5] = hi & 255;
    m[paddedLen - 4] = (lo >>> 24) & 255;
    m[paddedLen - 3] = (lo >>> 16) & 255;
    m[paddedLen - 2] = (lo >>> 8) & 255;
    m[paddedLen - 1] = lo & 255;

    var H = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ]);
    var w = new Uint32Array(64);

    for (var off = 0; off < paddedLen; off += 64) {
      for (i = 0; i < 16; i++) {
        w[i] = ((m[off + i * 4] << 24) | (m[off + i * 4 + 1] << 16) |
                (m[off + i * 4 + 2] << 8) | m[off + i * 4 + 3]) >>> 0;
      }
      for (i = 16; i < 64; i++) {
        var x = w[i - 15], y = w[i - 2];
        var s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
        var s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3];
      var e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 64; i++) {
        var S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
        var ch = ((e & f) ^ ((~e) & g)) >>> 0;
        var t1 = (h + S1 + ch + SHA_K[i] + w[i]) >>> 0;
        var S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
        var maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        var t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0;
      H[3] = (H[3] + d) >>> 0; H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    var hex = '';
    for (i = 0; i < 8; i++) hex += ('00000000' + H[i].toString(16)).slice(-8);
    return hex;
  }

  function sha256Hex(str) {
    try {
      if (window.crypto && crypto.subtle && typeof crypto.subtle.digest === 'function') {
        return crypto.subtle.digest('SHA-256', utf8Bytes(str)).then(function (buf) {
          var a = new Uint8Array(buf), s = '';
          for (var i = 0; i < a.length; i++) s += (a[i] < 16 ? '0' : '') + a[i].toString(16);
          return s;
        }).catch(function () { return sha256Fallback(str); });
      }
    } catch (e) {}
    return Promise.resolve(sha256Fallback(str));
  }

  function normNick(v) {
    var s = String(v == null ? '' : v).trim();
    try { if (s.normalize) s = s.normalize('NFC'); } catch (e) {}
    return s.slice(0, 20);
  }

  /* ───────────────────────── 저장소 ───────────────────────── */
  function uid() { return session && session.userId ? session.userId : null; }

  function readAccounts() {
    try {
      var o = JSON.parse(localStorage.getItem(ACCOUNTS_KEY) || '{}');
      return (o && typeof o === 'object') ? o : {};
    } catch (e) { return {}; }
  }
  function writeAccounts(a) {
    try { localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(a)); } catch (e) {}
  }
  function readSession() {
    try {
      var s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (s && s.userId && s.nickname && s.pinHash) return s;
    } catch (e) {}
    return null;
  }
  function writeSession(s) {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch (e) {}
  }

  function ns(rel) {
    var u = uid();
    if (!u) return null;
    return USER_PREFIX + u + '_' + rel;
  }
  function get(rel) {
    var k = ns(rel);
    if (!k) return null;
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }
  function getJSON(rel) {
    var raw = get(rel);
    if (raw == null) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }
  function set(rel, val) {
    var k = ns(rel);
    if (!k) return false;
    try { localStorage.setItem(k, val); scheduleSync(); return true; } catch (e) { return false; }
  }
  function setJSON(rel, obj) { return set(rel, JSON.stringify(obj)); }
  function remove(rel) {
    var k = ns(rel);
    if (!k) return false;
    try { localStorage.removeItem(k); scheduleSync(); return true; } catch (e) { return false; }
  }
  /* 현재 로그인 사용자의 relKey 접두사로 시작하는 항목 [{key(rel), fullKey, value}] */
  function entries(prefix) {
    var u = uid();
    if (!u) return [];
    var base = USER_PREFIX + u + '_' + (prefix || '');
    var skip = USER_PREFIX.length + u.length + 1;
    var out = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(base) === 0) {
          var rel = k.slice(skip);
          var raw = localStorage.getItem(k), val;
          try { val = JSON.parse(raw); } catch (e) { val = raw; }
          out.push({ key: rel, fullKey: k, value: val });
        }
      }
    } catch (e) {}
    out.sort(function (a, b) { return a.fullKey < b.fullKey ? -1 : (a.fullKey > b.fullKey ? 1 : 0); });
    return out;
  }
  function list(prefix) {
    return entries(prefix).map(function (en) { return en.value; })
      .filter(function (v) { return v != null; });
  }

  /* ───────────────────────── 서버 KV 동기화 ───────────────────────── */
  function serverAllowed() {
    try {
      var h = String(location.hostname || '').toLowerCase();
      if (!/^https?:$/.test(location.protocol) && location.protocol !== 'file:') return false;
      if (h.endsWith('.github.io') || location.protocol === 'file:') return false;
      return true;
    } catch (e) { return false; }
  }
  function apiUrl() {
    try { return new URL('../api/userdata', location.href).href; } catch (e) { return '../api/userdata'; }
  }
  function apiPost(payload, timeoutMs) {
    var ctrl = (window.AbortController ? new AbortController() : null);
    var timer = null;
    if (ctrl && timeoutMs) timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs);
    return fetch(apiUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      return r.json();
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }
  function collectData() {
    var u = uid();
    var watches = {}, logs = {};
    if (!u) return { watches: watches, logs: logs };
    var base = USER_PREFIX + u + '_';
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(base) !== 0) continue;
        var rel = k.slice(base.length);
        if (!DATA_KEY_RE.test(rel)) continue;
        var raw = localStorage.getItem(k), val;
        try { val = JSON.parse(raw); } catch (e) { val = raw; }
        if (rel.indexOf('_watch_') > 0) watches[rel] = val;
        else if (rel.indexOf('_log_') > 0) logs[rel] = val;
      }
    } catch (e) {}
    return { watches: watches, logs: logs };
  }
  /* 서버에서 받은 데이터 중 이 기기에 없는 항목만 추가 (overwrite=false) */
  function importData(data, overwrite) {
    if (!data || !uid()) return 0;
    var n = 0;
    var groups = [data.watches, data.logs];
    for (var g = 0; g < groups.length; g++) {
      var map = groups[g];
      if (!map || typeof map !== 'object') continue;
      for (var rel in map) {
        if (!Object.prototype.hasOwnProperty.call(map, rel)) continue;
        if (!DATA_KEY_RE.test(rel)) continue;
        if (!overwrite && get(rel) != null) continue;
        if (set(rel, JSON.stringify(map[rel]))) n++;
      }
    }
    return n;
  }
  function scheduleSync() {
    if (!session || !serverAllowed()) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { syncTimer = null; pushSync(); }, 600);
  }
  function pushSync() {
    if (!session || !serverAllowed() || syncing) return;
    syncing = true;
    var payload = {
      action: 'sync',
      userId: session.userId,
      nickname: session.nickname,
      pinHash: session.pinHash,
      data: collectData()
    };
    apiPost(payload, 4000).then(function (res) {
      if (res && res.ok) kvAvailable = (res.kv === true);
    }).catch(function () {}).then(function () { syncing = false; });
  }
  function pullFromServer() {
    if (!session || !serverAllowed()) return;
    apiPost({
      action: 'get',
      userId: session.userId,
      nickname: session.nickname,
      pinHash: session.pinHash
    }, 4000).then(function (res) {
      if (res && res.ok && res.kv === true && res.data) {
        kvAvailable = true;
        var added = importData(res.data, false);
        if (added > 0) notify({ type: 'refresh', reason: 'server-pull' });
        scheduleSync();
      } else if (res && res.ok && res.kv === false) {
        kvAvailable = false;
      }
    }).catch(function () {});
  }

  /* ───────────────────────── 변경 알림 ───────────────────────── */
  function notify(evt) {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](evt); } catch (e) {}
    }
  }
  function onChange(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  /* ───────────────────────── 로그인/로그아웃 ───────────────────────── */
  function loginWithPin(rawNick, pin) {
    var nick = normNick(rawNick);
    return Promise.all([
      sha256Hex(nick.toLowerCase() + ':' + pin),
      sha256Hex('ht_user:' + nick.toLowerCase())
    ]).then(function (h) {
      var pinHash = h[0];
      var userId = h[1].slice(0, 16);
      var accounts = readAccounts();
      var acc = accounts[userId];
      if (acc) {
        if (acc.pinHash !== pinHash) {
          var e1 = new Error('4자리 비밀번호가 일치하지 않습니다');
          e1.code = 'PIN_MISMATCH';
          throw e1;
        }
        return { userId: userId, nickname: acc.nickname || nick, pinHash: pinHash, serverData: null };
      }
      if (!serverAllowed()) {
        return { userId: userId, nickname: nick, pinHash: pinHash, serverData: null };
      }
      return apiPost({ action: 'login', userId: userId, nickname: nick, pinHash: pinHash }, 3500)
        .then(function (res) {
          if (res && res.ok === false) {
            var e2 = new Error(res.error || '4자리 비밀번호가 일치하지 않습니다');
            e2.code = 'PIN_MISMATCH';
            throw e2;
          }
          if (res && res.ok && res.kv === true) {
            kvAvailable = true;
            return { userId: userId, nickname: nick, pinHash: pinHash,
                     serverData: (res.data && typeof res.data === 'object') ? res.data : null };
          }
          if (res && res.ok && res.kv === false) kvAvailable = false;
          return { userId: userId, nickname: nick, pinHash: pinHash, serverData: null };
        }, function () {
          /* GitHub Pages·서버 미배포 등 — 로컬 사용자별 격리 모드로 계속 */
          return { userId: userId, nickname: nick, pinHash: pinHash, serverData: null };
        });
    });
  }

  function completeLogin(result) {
    var accounts = readAccounts();
    var prev = accounts[result.userId];
    accounts[result.userId] = {
      userId: result.userId,
      nickname: result.nickname,
      pinHash: result.pinHash,
      createdAt: (prev && prev.createdAt) || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    writeAccounts(accounts);
    session = {
      userId: result.userId,
      nickname: result.nickname,
      pinHash: result.pinHash,
      at: new Date().toISOString()
    };
    writeSession(session);
    if (result.serverData) importData(result.serverData, false);
    var p = pending;
    pending = null;
    closeModal(true);
    updateAuthUI();
    notify({ type: 'login', userId: session.userId, nickname: session.nickname });
    if (serverAllowed()) { pullFromServer(); scheduleSync(); }
    if (typeof p === 'function') { try { p(); } catch (e) {} }
  }

  function logout() {
    if (!session) return;
    try { pushSync(); } catch (e) {}
    session = null;
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
    pending = null;
    closeModal(true);
    updateAuthUI();
    notify({ type: 'logout' });
  }

  function requireAuth(fn) {
    if (session) {
      if (typeof fn === 'function') fn();
      return true;
    }
    pending = (typeof fn === 'function') ? fn : null;
    openModal();
    return false;
  }

  /* ───────────────────────── UI ───────────────────────── */
  function injectStyle() {
    if (document.getElementById('ht-auth-style')) return;
    var st = document.createElement('style');
    st.id = 'ht-auth-style';
    st.textContent = [
      '.ht-authbar{display:flex;justify-content:flex-end;margin:0 0 8px}',
      '.ht-auth-btn{display:inline-flex;align-items:center;gap:5px;max-width:100%;border:1px solid var(--line,#d0d7e2);background:var(--card,var(--panel,#fff));color:var(--ink,#111);border-radius:999px;padding:7px 13px;font-size:12.5px;font-weight:700;line-height:1.15;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.06);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.ht-auth-btn:active{transform:scale(.97)}',
      '.ht-auth-btn.on{border-color:var(--accent,var(--yellow,#2563eb))}',
      '.ht-lock{margin:14px 0;padding:24px 16px;border:1px dashed var(--line,#d0d7e2);border-radius:16px;background:var(--card,var(--panel,#fff));text-align:center;color:var(--ink,#111)}',
      '.ht-lock-ico{display:block;font-size:30px;line-height:1;margin-bottom:8px}',
      '.ht-lock h3{margin:0 0 6px;font-size:16px;letter-spacing:-.02em}',
      '.ht-lock p{margin:0 auto 15px;max-width:340px;font-size:13px;line-height:1.55;color:var(--dim,#667)}',
      '.ht-login-cta{border:none;border-radius:11px;padding:11px 22px;font-size:14px;font-weight:800;color:#fff;background:var(--accent,var(--yellow,#2563eb));cursor:pointer}',
      '.ht-login-cta:active{transform:scale(.97)}',
      'body.ht-modal-open{overflow:hidden}',
      '.ht-modal{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px}',
      '.ht-modal.hide{display:none!important}',
      '.ht-modal-bg{position:absolute;inset:0;background:rgba(5,10,20,.58)}',
      '.ht-card{position:relative;width:100%;max-width:360px;background:var(--card,var(--panel,#fff));color:var(--ink,#111);border:1px solid var(--line,#d0d7e2);border-radius:18px;padding:20px 16px 16px;box-shadow:0 18px 50px rgba(0,0,0,.4)}',
      '.ht-x{position:absolute;top:10px;right:10px;width:31px;height:31px;border-radius:50%;border:1px solid var(--line,#d0d7e2);background:transparent;color:var(--dim,#667);font-size:13px;line-height:1;cursor:pointer}',
      '.ht-badge{font-size:26px;line-height:1}',
      '.ht-card h2{margin:6px 0 4px;font-size:18px;letter-spacing:-.02em}',
      '.ht-sub{margin:0 0 12px;font-size:12px;line-height:1.5;color:var(--dim,#667)}',
      '.ht-lbl{display:block;margin:10px 0 4px;font-size:12px;font-weight:700;color:var(--ink,#111)}',
      '.ht-in{width:100%;box-sizing:border-box;border:1px solid var(--line,#d0d7e2);border-radius:11px;padding:11px 12px;font-size:15px;font-family:inherit;background:var(--bg,#f6f8fb);color:var(--ink,#111);outline:none}',
      '.ht-in:focus{border-color:var(--accent,var(--yellow,#2563eb));box-shadow:0 0 0 2px var(--accent-soft,rgba(37,99,235,.15))}',
      '.ht-pin{letter-spacing:.35em;font-size:18px}',
      '.ht-err{min-height:18px;margin:8px 0 0;font-size:12px;font-weight:700;color:var(--up,#e5322d);line-height:1.4}',
      '.ht-submit{width:100%;margin-top:8px;border:none;border-radius:12px;padding:12px 14px;font-size:14.5px;font-weight:800;color:#fff;background:var(--accent,var(--yellow,#2563eb));cursor:pointer}',
      '.ht-submit:disabled{opacity:.6;cursor:default}',
      '.ht-submit:active{transform:scale(.98)}'
    ].join('\n');
    document.head.appendChild(st);
  }

  function updateAuthUI() {
    var btn = document.getElementById('htAuthBtn');
    if (btn) {
      if (session) {
        btn.textContent = '👤 ' + session.nickname + ' · 로그아웃';
        btn.classList.add('on');
        btn.setAttribute('aria-label', session.nickname + ' 님 로그인됨 · 누르면 로그아웃');
        btn.title = '로그아웃';
      } else {
        btn.textContent = '👤 로그인';
        btn.classList.remove('on');
        btn.setAttribute('aria-label', '닉네임과 4자리 비밀번호로 로그인');
        btn.title = '로그인';
      }
    }
    var modal = document.getElementById('htModal');
    if (modal) modal.setAttribute('data-logged-in', session ? '1' : '0');
  }

  function setLocked(on) {
    lockState = !!on;
    var el = document.getElementById('htLock');
    if (el) el.classList.toggle('hide', !lockState);
  }

  function openModal() {
    if (!modalEl) return;
    lastFocus = document.activeElement;
    var err = document.getElementById('htErr');
    if (err) err.textContent = '';
    modalEl.classList.remove('hide');
    document.body.classList.add('ht-modal-open');
    var nick = document.getElementById('htNick');
    var pin = document.getElementById('htPin');
    if (nick && !session && !nick.value) setTimeout(function () { try { nick.focus(); } catch (e) {} }, 30);
    else if (pin) setTimeout(function () { try { pin.focus(); } catch (e) {} }, 30);
  }

  function closeModal(keepPending) {
    if (modalEl) modalEl.classList.add('hide');
    document.body.classList.remove('ht-modal-open');
    if (!keepPending) pending = null;
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (e) {} }
    lastFocus = null;
  }

  function showErr(msg) {
    var err = document.getElementById('htErr');
    if (err) err.textContent = msg || '';
  }

  function submitLogin() {
    var nickEl = document.getElementById('htNick');
    var pinEl = document.getElementById('htPin');
    var btn = document.getElementById('htSubmit');
    if (!nickEl || !pinEl) return;
    var nick = normNick(nickEl.value);
    var pin = String(pinEl.value || '').trim();
    if (!nick) { showErr('닉네임을 입력해 주세요'); try { nickEl.focus(); } catch (e) {} return; }
    if (!/^\d{4}$/.test(pin)) { showErr('4자리 숫자 비밀번호를 입력해 주세요'); try { pinEl.focus(); } catch (e) {} return; }
    showErr('');
    if (btn) { btn.disabled = true; btn.textContent = '확인 중…'; }
    loginWithPin(nick, pin).then(function (res) {
      if (btn) { btn.disabled = false; btn.textContent = '로그인'; }
      pinEl.value = '';
      completeLogin(res);
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = '로그인'; }
      var msg = (e && e.message) ? e.message : '로그인하지 못했어요';
      showErr(msg);
      pinEl.value = '';
      try { pinEl.focus(); } catch (e2) {}
    });
  }

  function initDom() {
    if (document.getElementById('htModal')) return;
    injectStyle();

    var wrap = document.querySelector('.wrap') || document.body;

    /* 상단 로그인 버튼 (mnav 바로 아래) */
    var bar = document.createElement('div');
    bar.className = 'ht-authbar';
    bar.id = 'htAuthBar';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ht-auth-btn';
    btn.id = 'htAuthBtn';
    btn.textContent = '👤 로그인';
    bar.appendChild(btn);
    var mnav = document.querySelector('.mnav');
    if (mnav && mnav.parentNode) mnav.parentNode.insertBefore(bar, mnav.nextSibling);
    else wrap.insertBefore(bar, wrap.firstChild);
    btn.addEventListener('click', function () {
      if (session) logout();
      else openModal();
    });

    /* 비로그인 잠금 안내 */
    var lock = document.createElement('div');
    lock.id = 'htLock';
    lock.className = 'ht-lock hide';
    lock.setAttribute('role', 'status');
    lock.innerHTML = '<span class="ht-lock-ico">🔐</span><h3>로그인이 필요해요</h3>' +
      '<p>닉네임과 4자리 비밀번호로 로그인하면 나만의 관심종목·매매일지를 관리할 수 있어요</p>' +
      '<button type="button" class="ht-login-cta" id="htLockBtn">🔐 로그인</button>';
    var anchor = document.querySelector('.tabs') || document.querySelector('.pulse-grid') || bar;
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(lock, anchor.nextSibling);
    else wrap.appendChild(lock);
    var lb = document.getElementById('htLockBtn');
    if (lb) lb.addEventListener('click', function () { openModal(); });

    /* 로그인 모달 */
    var m = document.createElement('div');
    m.className = 'ht-modal hide';
    m.id = 'htModal';
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    m.setAttribute('aria-labelledby', 'htModalTitle');
    m.innerHTML = '<div class="ht-modal-bg" data-ht-close="1"></div>' +
      '<form class="ht-card" id="htLoginForm" autocomplete="off" novalidate>' +
        '<button type="button" class="ht-x" id="htModalClose" aria-label="닫기">✕</button>' +
        '<div class="ht-badge">🔐</div>' +
        '<h2 id="htModalTitle">로그인</h2>' +
        '<p class="ht-sub">닉네임과 4자리 숫자 비밀번호를 입력해 주세요.<br>처음 쓰는 닉네임이면 새 계정이 만들어져요.</p>' +
        '<label class="ht-lbl" for="htNick">닉네임</label>' +
        '<input class="ht-in" id="htNick" type="text" maxlength="20" placeholder="예: 호야" autocomplete="off" autocapitalize="off" spellcheck="false">' +
        '<label class="ht-lbl" for="htPin">4자리 비밀번호</label>' +
        '<input class="ht-in ht-pin" id="htPin" type="password" inputmode="numeric" pattern="\\d{4}" maxlength="4" placeholder="••••" autocomplete="off">' +
        '<div class="ht-err" id="htErr" role="alert" aria-live="polite"></div>' +
        '<button class="ht-submit" id="htSubmit" type="submit">로그인</button>' +
      '</form>';
    document.body.appendChild(m);
    modalEl = m;

    var pin = document.getElementById('htPin');
    if (pin) {
      pin.addEventListener('input', function () {
        var v = String(pin.value || '').replace(/\D/g, '').slice(0, 4);
        if (v !== pin.value) pin.value = v;
      });
      pin.addEventListener('keydown', function (ev) {
        if (ev && ev.key === 'Enter') { ev.preventDefault(); submitLogin(); }
      });
    }
    var nick = document.getElementById('htNick');
    if (nick) nick.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Enter') { ev.preventDefault(); if (pin) pin.focus(); }
    });

    var form = document.getElementById('htLoginForm');
    if (form) form.addEventListener('submit', function (ev) { ev.preventDefault(); submitLogin(); });

    m.addEventListener('click', function (ev) {
      if (ev.target && ev.target.closest && (ev.target.closest('[data-ht-close]') || ev.target.closest('#htModalClose'))) {
        closeModal(false);
      }
    });

    document.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape' && modalEl && !modalEl.classList.contains('hide')) {
        ev.stopPropagation();
        closeModal(false);
      }
    }, true);

    updateAuthUI();
    setLocked(lockState);
  }

  /* ───────────────────────── 초기화 ───────────────────────── */
  session = readSession();
  if (session) {
    var accs = readAccounts();
    if (!accs[session.userId]) {
      accs[session.userId] = {
        userId: session.userId, nickname: session.nickname, pinHash: session.pinHash,
        createdAt: session.at || new Date().toISOString()
      };
      writeAccounts(accs);
    }
  }

  window.HTAuth = {
    current: function () {
      return session ? { userId: session.userId, nickname: session.nickname, pinHash: session.pinHash } : null;
    },
    isLoggedIn: function () { return !!session; },
    userId: function () { return session ? session.userId : null; },
    ns: ns,
    get: get,
    getJSON: getJSON,
    set: set,
    setJSON: setJSON,
    remove: remove,
    entries: entries,
    list: list,
    requireAuth: requireAuth,
    openLogin: function () { openModal(); },
    logout: logout,
    onChange: onChange,
    setLocked: setLocked,
    _sha256Fallback: sha256Fallback,
    _sha256Hex: sha256Hex,
    _userIdFor: function (nick) {
      return sha256Hex('ht_user:' + normNick(nick).toLowerCase()).then(function (h) { return h.slice(0, 16); });
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initDom);
  else initDom();
})();

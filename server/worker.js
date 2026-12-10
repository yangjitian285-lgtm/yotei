// =====================================================================
//  よてい 通知サーバー(Cloudflare Workers の無料プランで動かす)
//
//  1分ごとに動いて、アプリを閉じていても届くプッシュ通知を送ります。
//   ・朝のまとめ(今日の予定)
//   ・予定の○分前のお知らせ
//   ・相手が共有の予定を変えたときのお知らせ
//
//  Cloudflare の画面で設定するもの(README の手順を参照)
//   ・シークレット FIREBASE_SERVICE_ACCOUNT … Firebase の「サービスアカウントの秘密鍵」
//                                          (ダウンロードした JSON ファイルの中身をまるごと)
//   ・Cron トリガー  * * * * *(毎分)
//
//  ライブラリは使っていないので、このファイルを丸ごと貼り付ければ動きます。
//  Firestore の読み取りは 1日 数千回 程度(無料枠 5万回/日)に収まるようにしています。
// =====================================================================

const REBUILD_EVERY_MIN = 5;          // 予定と設定を読み直す間隔(分)
const GRACE_MS = 10 * 60e3;           // 時刻を過ぎた通知を何分後まで送るか
const ACT_WINDOW_MS = 15 * 60e3;      // 相手の更新をさかのぼって確認する範囲
const MAX_USERS = 10;                 // 1回に扱う人数の上限(Workers の無料枠の制限対策)
const MAX_SUBS = 5;                   // 1人あたりの端末数の上限
const PUSH_HOSTS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /\.notify\.windows\.com$/, /(^|\.)push\.services\.mozilla\.com$/];
const TIME = /^\d{2}:\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WD = ['日', '月', '火', '水', '木', '金', '土'];

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env, event.scheduledTime));
  },
  // 動作確認用のページ(ブラウザで Worker の URL を開くと表示)
  async fetch(req, env) {
    if (new URL(req.url).pathname !== '/') return new Response('Not Found', { status: 404 });
    return statusPage(env);
  },
};

// ================= 毎分の処理 =================
async function run(env, now) {
  let fs;
  try {
    fs = new Firestore(readServiceAccount(env));
  } catch (e) {
    console.log('[yotei]', e.message);
    return;
  }
  const state = (await fs.getJson('_server/state').catch(() => null)) || {};
  state.sent ??= {};
  for (const k of ['rem', 'act', 'digest', 'test']) state.sent[k] ??= {};
  const ctx = { fs, state, now, subject: env.VAPID_SUBJECT || `https://${fs.projectId}.firebaseapp.com/`, dirty: false, vapid: null };
  try {
    if (!state.setupKey) {
      ctx.vapid = await ensureSetup(fs);
      state.setupKey = ctx.vapid.publicKey;
      ctx.dirty = true;
    }
    const minute = Math.floor(now / 60e3);
    if (!state.plan || minute % REBUILD_EVERY_MIN === 0 || now - state.plan.builtAt > (REBUILD_EVERY_MIN + 1) * 60e3) {
      state.plan = await buildPlan(ctx);
      ctx.dirty = true;
      await sendTests(ctx);
    }
    await sendDigests(ctx);
    await sendReminders(ctx);
    await sendActivity(ctx);
    if (state.lastError) { state.lastError = null; ctx.dirty = true; }
  } catch (e) {
    console.log('[yotei] error', e && (e.stack || e));
    const msg = String((e && e.message) || e).slice(0, 500);
    if (state.lastError?.msg !== msg) { state.lastError = { msg, at: now }; ctx.dirty = true; }
  }
  if (ctx.dirty) {
    prune(state, now);
    await fs.setJson('_server/state', state).catch((e) => console.log('[yotei] state save failed', e.message));
  }
}

// 通知を送る相手・端末・これからの予定をまとめて読む(5分ごと)
async function buildPlan(ctx) {
  const { fs, now, state } = ctx;
  const plan = { builtAt: now, users: {}, couples: {}, reminders: [] };
  const sharedCache = new Map();
  const pushDocs = (await fs.list('push')).slice(0, MAX_USERS);
  for (const p of pushDocs) {
    const uid = p._id;
    const prefs = normPrefs(p);
    const wantsTest = p.testAt > (state.sent.test[uid] || 0) && now - p.testAt < 3600e3;
    if (!prefs.morning && !prefs.remind && !prefs.partner && !wantsTest) continue;
    const subs = (await fs.list(`push/${uid}/subs`)).filter(validSub).slice(0, MAX_SUBS)
      .map((s) => ({ id: s._id, endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }));
    if (!subs.length) continue;
    const couple = (await fs.query('', 'couples', [where('members', 'array-contains', uid)], 1))[0];
    if (couple && Array.isArray(couple.members)) {
      plan.couples[couple._id] = { members: couple.members, profiles: couple.profiles || {} };
    }
    const u = { ...prefs, subs, cid: couple ? couple._id : null, testAt: Number(p.testAt) || 0 };
    plan.users[uid] = u;
    if (!prefs.remind) continue;

    // 今日と明日の「時間が決まっている自分/ふたりの予定」からリマインドを作る
    const today = localParts(now, u.tz).date;
    const range = [where('startDate', '>=', today), where('startDate', '<=', addDays(today, 1))];
    const priv = await fs.query(`users/${uid}`, 'events', range);
    let shared = [];
    if (u.cid) {
      const k = `${u.cid}|${today}`;
      if (!sharedCache.has(k)) sharedCache.set(k, await fs.query(`couples/${u.cid}`, 'events', range));
      shared = sharedCache.get(k);
    }
    for (const e of mergeEvents(priv, shared, uid)) {
      if (e.allDay || !TIME.test(e.startTime || '') || !DATE.test(e.startDate || '')) continue;
      if (e.owner !== uid && e.owner !== 'both') continue;
      const startAt = zonedTime(e.startDate, e.startTime, u.tz);
      const fireAt = startAt - u.remindMin * 60e3;
      if (fireAt < now - GRACE_MS || fireAt > now + 2 * 86400e3) continue;
      plan.reminders.push({
        key: `${uid}|${e.id || e._id}|${e.startDate}T${e.startTime}|${u.remindMin}`,
        uid, fireAt, startAt, time: e.startTime, both: e.owner === 'both',
        title: String(e.title || '(タイトルなし)').slice(0, 100), place: String(e.place || '').slice(0, 100),
      });
    }
  }
  return plan;
}

async function sendTests(ctx) {
  const { state, now } = ctx;
  for (const [uid, u] of Object.entries(state.plan.users)) {
    if (!(u.testAt > (state.sent.test[uid] || 0)) || now - u.testAt > 3600e3) continue;
    state.sent.test[uid] = u.testAt;
    ctx.dirty = true;
    await sendToUser(ctx, uid, { title: 'よてい', body: 'テスト通知です。これが見えていれば設定は完了です。', tag: 'test' }, { ttl: 3600 });
  }
}

async function sendDigests(ctx) {
  const { state, now } = ctx;
  for (const [uid, u] of Object.entries(state.plan.users)) {
    if (!u.morning) continue;
    const { date: today, time } = localParts(now, u.tz);
    if (state.sent.digest[uid] === today) continue;
    // 設定時刻から1時間以内だけ送る(サーバーが止まっていた日に夜になって届かないように)
    if (time < u.morningTime || toMin(time) - toMin(u.morningTime) > 60) continue;
    state.sent.digest[uid] = today;
    ctx.dirty = true;
    const msg = await buildDigest(ctx, uid, u, today);
    if (msg) await sendToUser(ctx, uid, msg, { ttl: 6 * 3600 });
  }
}

async function buildDigest(ctx, uid, u, today) {
  const { fs, state } = ctx;
  const range = [where('startDate', '>=', addDays(today, -31)), where('startDate', '<=', today)];
  const priv = await fs.query(`users/${uid}`, 'events', range);
  const shared = u.cid ? await fs.query(`couples/${u.cid}`, 'events', range) : [];
  const evs = mergeEvents(priv, shared, uid)
    .filter((e) => DATE.test(e.startDate || '') && (e.endDate || e.startDate) >= today)
    .sort((a, b) => (!!b.allDay - !!a.allDay) || String(a.startTime || '').localeCompare(String(b.startTime || '')));
  const annivs = [
    ...(await fs.list(`users/${uid}/anniversaries`)),
    ...(u.cid ? await fs.list(`couples/${u.cid}/anniversaries`) : []),
  ].filter((a) => DATE.test(a.date || '') && (a.yearly ? a.date.slice(5) === today.slice(5) && today >= a.date : a.date === today));
  if (!evs.length && !annivs.length) return null; // 予定がない日は送らない

  const couple = u.cid ? state.plan.couples[u.cid] : null;
  const name = (id) => couple?.profiles?.[id]?.name || '相手';
  const who = (e) => (!couple || e.owner === uid ? '' : e.owner === 'both' ? '(ふたり)' : `(${name(e.owner)})`);
  const title = (e) => (e.visibility === 'busy' && e.owner !== uid ? '予定あり' : e.title || '(タイトルなし)');
  const when = (e) => {
    if (e.allDay) return '終日';
    if (e.startDate < today) return e.endDate === today && e.endTime ? `〜${e.endTime}` : '終日';
    return e.startTime || '時間未定';
  };
  const lines = [...annivs.map((a) => `🎉 ${a.title}`), ...evs.map((e) => `${when(e)} ${title(e)}${who(e)}`)];
  const MAX = 10;
  return {
    title: evs.length ? `${fmtDate(today)} 今日の予定 ${evs.length}件` : `${fmtDate(today)} 今日は記念日です`,
    body: lines.slice(0, MAX).join('\n') + (lines.length > MAX ? `\nほか${lines.length - MAX}件` : ''),
    tag: `digest-${today}`,
  };
}

async function sendReminders(ctx) {
  const { state, now } = ctx;
  for (const r of state.plan.reminders) {
    if (r.fireAt > now || now - r.fireAt > GRACE_MS || state.sent.rem[r.key]) continue;
    const u = state.plan.users[r.uid];
    if (!u || !u.remind) continue;
    state.sent.rem[r.key] = now;
    ctx.dirty = true;
    const left = Math.round((r.startAt - now) / 60e3);
    if (left < -5) continue; // もう始まっている
    const h = Math.floor(left / 60), m = left % 60;
    const soon = left <= 0 ? '今から' : `あと${h ? `${h}時間` : ''}${m ? `${m}分` : ''}`;
    await sendToUser(ctx, r.uid, {
      title: (r.both ? 'ふたりの予定: ' : '') + r.title,
      body: `${r.time}から(${soon})${r.place ? ` ・ ${r.place}` : ''}`,
      tag: r.key,
    }, { ttl: Math.max(60, Math.round((r.startAt - now) / 1000) + 600), urgency: 'high' });
  }
}

async function sendActivity(ctx) {
  const { state, now, fs } = ctx;
  for (const [cid, c] of Object.entries(state.plan.couples)) {
    const targets = (c.members || []).filter((m) => state.plan.users[m]?.partner);
    if (!targets.length) continue;
    const acts = (await fs.query(`couples/${cid}`, 'activity', [where('at', '>', now - ACT_WINDOW_MS)], 50))
      .sort((a, b) => a.at - b.at);
    for (const a of acts) {
      const id = a.id || a._id;
      if (state.sent.act[id]) continue;
      state.sent.act[id] = now;
      ctx.dirty = true;
      for (const to of targets) {
        if (to === a.by) continue;
        const badge = await unseenCount(fs, cid, to).catch(() => null);
        await sendToUser(ctx, to, { title: 'よてい', body: actText(a, c), tag: id, badge }, { ttl: 86400 });
      }
    }
  }
}

// アイコンのバッジに出す「まだ見ていない更新」の数(アプリの表示と同じ数え方)
async function unseenCount(fs, cid, uid) {
  const u = await fs.get(`users/${uid}`);
  const seen = Number(u?.lastSeenAt) || 0;
  const list = await fs.query(`couples/${cid}`, 'activity', [where('at', '>', seen)], 30);
  return list.filter((x) => x.by !== uid).length;
}

function actText(a, c) {
  const verb = { add: '追加', edit: '変更', delete: '削除' }[a.type] || '更新';
  const name = c.profiles?.[a.by]?.name || '相手';
  return `${name}さんが「${a.title || '予定'}」${DATE.test(a.date || '') ? `(${fmtDate(a.date)})` : ''}を${verb}しました`;
}

// 自分の「予定ありのみ」の予定は、共有側の目隠しデータと自分用の本体が両方あるので本体だけ使う
function mergeEvents(priv, shared, uid) {
  const privIds = new Set(priv.map((e) => e.id || e._id));
  return [...shared.filter((e) => !(e.visibility === 'busy' && e.owner === uid && privIds.has(e.id || e._id))), ...priv];
}

function normPrefs(p) {
  const n = Number(p.remindMin);
  return {
    morning: p.morning === true,
    morningTime: TIME.test(p.morningTime || '') ? p.morningTime : '07:00',
    remind: p.remind === true,
    remindMin: Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 0), 1440) : 15,
    partner: p.partner === true,
    tz: validTz(p.tz),
  };
}

function validSub(s) {
  try {
    const u = new URL(s.endpoint);
    return u.protocol === 'https:' && PUSH_HOSTS.some((r) => r.test(u.hostname))
      && typeof s.p256dh === 'string' && typeof s.auth === 'string';
  } catch {
    return false;
  }
}

function prune(state, now) {
  const old = now - 2 * 86400e3;
  for (const k of ['rem', 'act']) {
    for (const [key, at] of Object.entries(state.sent[k])) if (at < old) delete state.sent[k][key];
  }
  const users = state.plan?.users || {};
  for (const uid of Object.keys(state.sent.digest)) if (!users[uid]) delete state.sent.digest[uid];
}

// ================= プッシュ通知の送信(Web Push / VAPID) =================
async function sendToUser(ctx, uid, msg, opt = {}) {
  const u = ctx.state.plan.users[uid];
  if (!u || !u.subs.length) return;
  ctx.vapid ||= await getVapid(ctx.fs);
  const payload = enc.encode(JSON.stringify(msg));
  for (const s of [...u.subs]) {
    try {
      const res = await webPush(s, payload, ctx.vapid, ctx.subject, opt);
      if (res.status === 404 || res.status === 410) {
        // アプリが消された・通知がオフにされた端末は登録を消す
        await ctx.fs.del(`push/${uid}/subs/${s.id}`).catch(() => {});
        u.subs = u.subs.filter((x) => x.id !== s.id);
        ctx.dirty = true;
      } else if (!res.ok) {
        console.log('[yotei] push failed', res.status, (await res.text()).slice(0, 300));
      }
    } catch (e) {
      console.log('[yotei] push error', e && e.message);
    }
  }
}

async function webPush(sub, payload, vapid, subject, { ttl = 86400, urgency = 'normal' } = {}) {
  const body = await encryptPayload(sub, payload);
  const jwt = await vapidJwt(new URL(sub.endpoint).origin, subject, vapid);
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(ttl),
      Urgency: urgency,
    },
    body,
  });
}

// RFC 8291(Web Push の暗号化)
async function encryptPayload(sub, payload) {
  const uaPublic = b64dec(sub.p256dh);
  const authSecret = b64dec(sub.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const prkKey = await hmac(authSecret, ecdh);
  const ikm = await hmac(prkKey, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic, ONE));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), ONE))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), ONE))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(payload, new Uint8Array([2]))));
  const header = new Uint8Array(21 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, cipher);
}

const jwtCache = new Map();
async function vapidJwt(aud, subject, vapid) {
  const hit = jwtCache.get(aud);
  if (hit && hit.pub === vapid.publicKey && hit.exp > Date.now() + 5 * 60e3) return hit.jwt;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const head = b64json({ typ: 'JWT', alg: 'ES256' });
  const claims = b64json({ aud, exp, sub: subject });
  const { kty, crv, x, y, d } = vapid.privateJwk;
  const key = await crypto.subtle.importKey('jwk', { kty, crv, x, y, d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${claims}`));
  const jwt = `${head}.${claims}.${b64(sig)}`;
  jwtCache.set(aud, { jwt, exp: exp * 1000, pub: vapid.publicKey });
  return jwt;
}

// 通知用の鍵(VAPID)。最初の1回だけ作って Firestore に保存する
let vapidCache = null;
async function getVapid(fs) {
  if (vapidCache) return vapidCache;
  let v = await fs.getJson('_server/vapid');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const { kty, crv, x, y, d } = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const nv = { publicKey: b64(await crypto.subtle.exportKey('raw', kp.publicKey)), privateJwk: { kty, crv, x, y, d }, createdAt: Date.now() };
    try {
      await fs.setJson('_server/vapid', nv, { mustNotExist: true });
      v = nv;
    } catch (e) {
      v = await fs.getJson('_server/vapid'); // 同時に作られた場合は先にできた方を使う
      if (!v) throw e;
    }
  }
  vapidCache = v;
  return v;
}

// アプリが読む公開鍵(公開してよい値)を config/push に置く
async function ensureSetup(fs) {
  const v = await getVapid(fs);
  const c = await fs.get('config/push');
  if (!c || c.vapidPublicKey !== v.publicKey) await fs.set('config/push', { vapidPublicKey: v.publicKey });
  return v;
}

// ================= 動作確認ページ =================
let statusCache = null;
async function statusPage(env) {
  // 何度も開かれても Firestore を読みすぎないよう30秒キャッシュ
  if (statusCache && statusCache.exp > Date.now()) return htmlResponse(statusCache.html);
  const rows = [];
  let ok = true;
  try {
    const sa = readServiceAccount(env);
    rows.push(['Firebase プロジェクト', sa.project_id]);
    const fs = new Firestore(sa);
    await ensureSetup(fs);
    rows.push(['通知用の鍵', '準備OK(アプリの設定画面から通知をオンにできます)']);
    const st = await fs.getJson('_server/state');
    rows.push(['最後に予定を確認した時刻', st?.plan ? `${fmtJst(st.plan.builtAt)}(日本時間)` : 'まだ(Cron トリガーを設定すると1分ごとに動きます)']);
    if (st?.plan) rows.push(['通知を受け取る端末', `${Object.values(st.plan.users).reduce((n, u) => n + u.subs.length, 0)}台`]);
    if (st?.lastError) { ok = false; rows.push(['直近のエラー', `${fmtJst(st.lastError.at)} ${st.lastError.msg}`]); }
  } catch (e) {
    ok = false;
    rows.push(['エラー', String((e && e.message) || e)]);
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>よてい 通知サーバー</title>
<style>body{font-family:-apple-system,"Hiragino Sans","Yu Gothic UI",sans-serif;max-width:640px;margin:32px auto;padding:0 16px;color:#1f2937}
h1{font-size:20px}.st{font-weight:700;color:${ok ? '#059669' : '#dc2626'}}td{padding:6px 8px;border-bottom:1px solid #e5e7eb;vertical-align:top}td:first-child{color:#6b7280;white-space:nowrap}</style>
<h1>よてい 通知サーバー</h1><p class="st">${ok ? '動いています' : '設定を確認してください'}</p>
<table>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table>`;
  statusCache = { html, exp: Date.now() + 30e3 };
  return htmlResponse(html);
}
const htmlResponse = (html) => new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });

// ================= Firestore(REST API・管理者権限) =================
function readServiceAccount(env) {
  const raw = env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('シークレット FIREBASE_SERVICE_ACCOUNT が設定されていません');
  let sa;
  try {
    sa = JSON.parse(raw);
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT を JSON として読めません(ダウンロードしたファイルの中身を { から } までまるごと貼ってください)');
  }
  if (!sa.client_email || !sa.private_key || !sa.project_id) throw new Error('FIREBASE_SERVICE_ACCOUNT の中身が足りません(サービスアカウントの秘密鍵ファイルか確認してください)');
  return sa;
}

let tokenCache = null;
async function googleToken(sa) {
  if (tokenCache && tokenCache.email === sa.client_email && tokenCache.exp > Date.now() + 120e3) return tokenCache.token;
  const now = Math.floor(Date.now() / 1000);
  const head = b64json({ alg: 'RS256', typ: 'JWT', kid: sa.private_key_id });
  const claims = b64json({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const der = b64dec(sa.private_key.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${claims}`));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${b64(sig)}` }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`Google の認証に失敗しました(${res.status} ${j.error || ''} ${j.error_description || ''})`);
  tokenCache = { email: sa.client_email, token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}

const OPS = { '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL', '>': 'GREATER_THAN', '>=': 'GREATER_THAN_OR_EQUAL', '==': 'EQUAL', 'array-contains': 'ARRAY_CONTAINS' };
const where = (field, op, value) => ({ fieldFilter: { field: { fieldPath: field }, op: OPS[op], value: encVal(value) } });

class Firestore {
  constructor(sa) {
    this.sa = sa;
    this.projectId = sa.project_id;
    this.base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
  }
  async req(method, url, body) {
    const token = await googleToken(this.sa);
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404 && method === 'GET') return null;
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`Firestore ${method} ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return text ? JSON.parse(text) : {};
  }
  async get(path) {
    const d = await this.req('GET', `${this.base}/${path}`);
    return d ? docOf(d) : null;
  }
  async list(path) {
    const out = [];
    let page = '';
    do {
      const d = await this.req('GET', `${this.base}/${path}?pageSize=300${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`);
      out.push(...((d && d.documents) || []).map(docOf));
      page = (d && d.nextPageToken) || '';
    } while (page);
    return out;
  }
  async query(parent, collectionId, filters, limit) {
    const q = { from: [{ collectionId }] };
    if (filters.length) q.where = filters.length === 1 ? filters[0] : { compositeFilter: { op: 'AND', filters } };
    if (limit) q.limit = limit;
    const rows = await this.req('POST', parent ? `${this.base}/${parent}:runQuery` : `${this.base}:runQuery`, { structuredQuery: q });
    return (rows || []).filter((r) => r.document).map((r) => docOf(r.document));
  }
  set(path, obj, { mustNotExist = false } = {}) {
    return this.req('PATCH', `${this.base}/${path}${mustNotExist ? '?currentDocument.exists=false' : ''}`, { fields: encFields(obj) });
  }
  del(path) {
    return this.req('DELETE', `${this.base}/${path}`);
  }
  // サーバー専用のデータは JSON 文字列1つで保存する(アプリからは読めない場所)
  async getJson(path) {
    const d = await this.get(path);
    return d && typeof d.json === 'string' ? JSON.parse(d.json) : null;
  }
  setJson(path, obj, opts) {
    return this.set(path, { json: JSON.stringify(obj) }, opts);
  }
}

function decVal(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('mapValue' in v) return decFields(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decVal);
  return undefined;
}
const decFields = (f) => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, decVal(v)]));
const docOf = (d) => ({ ...decFields(d.fields), _id: d.name.split('/').pop() });
function encVal(x) {
  if (typeof x === 'string') return { stringValue: x };
  if (typeof x === 'boolean') return { booleanValue: x };
  if (typeof x === 'number') return Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(encVal) } };
  if (x && typeof x === 'object') return { mapValue: { fields: encFields(x) } };
  return { nullValue: null };
}
const encFields = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, encVal(v)]));

// ================= 日付・時刻(利用者のタイムゾーンで計算) =================
const fmtCache = new Map();
function validTz(tz) {
  if (typeof tz !== 'string' || !tz) return 'Asia/Tokyo';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'Asia/Tokyo';
  }
}
function localParts(ms, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    fmtCache.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { date: `${o.year}-${o.month}-${o.day}`, time: `${o.hour === '24' ? '00' : o.hour}:${o.minute}` };
}
const asUtc = ({ date, time }) => {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm);
};
// 「その地域の YYYY-MM-DD HH:MM」が世界時で何時かを求める
function zonedTime(date, time, tz) {
  const guess = asUtc({ date, time });
  let t = guess - (asUtc(localParts(guess, tz)) - guess);
  const off2 = asUtc(localParts(t, tz)) - t;
  if (t + off2 !== guess) t = guess - off2;
  return t;
}
function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function fmtDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return `${m}/${d}(${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
}
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const fmtJst = (ms) => { const p = localParts(ms, 'Asia/Tokyo'); return `${p.date} ${p.time}`; };

// ================= 小道具 =================
const enc = new TextEncoder();
const ONE = new Uint8Array([1]);
function concat(...arrs) {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const b64json = (o) => b64(enc.encode(JSON.stringify(o)));
function b64dec(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

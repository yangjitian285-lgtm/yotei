// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: blue; icon-glyph: calendar-alt;

// =====================================================================
//  よてい ウィジェット(iPhone の無料アプリ「Scriptable」用)
//  ホーム画面・ロック画面に今日の予定を表示します。使い方は README を参照。
//
//  ・パスワードは保存しません。ログイン後の「合い鍵」(リフレッシュトークン)だけを
//    iPhone のキーチェーンに保存します。「ログアウト」で消せます
//  ・表示が更新されるタイミングは iOS が決めます(だいたい15分〜1時間おき)
// =====================================================================

// firebase-config.js と同じ値(公開されても問題ない種類の値です)
const FIREBASE_API_KEY = 'AIzaSyB-n28eEuRntdLELDsyX4vzWzEnbX8T3T0';
const FIREBASE_PROJECT_ID = 'yotei-13f54';
// ウィジェットをタップしたときに開く よてい のアドレス(GitHub Pages の公開URL)
// iPhone の仕組み上、ホーム画面のアプリではなく Safari で開きます
const APP_URL = 'https://yangjitian285-lgtm.github.io/yotei/';

const KC_TOKEN = 'yotei.refreshToken';
const KC_UID = 'yotei.uid';
const BOTH = '#6366f1';
const ANNIV = '#ec4899';
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const FS = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;
const fm = FileManager.local();
const CACHE = fm.joinPath(fm.cacheDirectory(), 'yotei-widget-cache.json');

const C = {
  bg: Color.dynamic(new Color('#ffffff'), new Color('#1c1f26')),
  text: Color.dynamic(new Color('#1f2937'), new Color('#e5e7eb')),
  muted: Color.dynamic(new Color('#6b7280'), new Color('#9ca3af')),
  accent: Color.dynamic(new Color('#2563eb'), new Color('#60a5fa')),
  warn: Color.dynamic(new Color('#dc2626'), new Color('#f87171')),
};

async function appMenu() {
  if (!Keychain.contains(KC_TOKEN)) {
    if (!(await login())) return;
    return await (await buildWidget('medium')).presentMedium();
  }
  const a = new Alert();
  a.title = 'よてい ウィジェット';
  a.message = 'ログイン済みです。ホーム画面を長押し →「+」→「Scriptable」でウィジェットを追加し、Script にこのスクリプトを選んでください。\n\nウィジェットをタップすると Safari で よてい が開きます(はじめの1回だけ Safari でもログインが必要です)。';
  a.addAction('プレビュー(小)');
  a.addAction('プレビュー(中)');
  a.addAction('プレビュー(大)');
  a.addDestructiveAction('ログアウト');
  a.addCancelAction('閉じる');
  const i = await a.presentAlert();
  if (i === 0) await (await buildWidget('small')).presentSmall();
  if (i === 1) await (await buildWidget('medium')).presentMedium();
  if (i === 2) await (await buildWidget('large')).presentLarge();
  if (i === 3) {
    Keychain.remove(KC_TOKEN);
    if (Keychain.contains(KC_UID)) Keychain.remove(KC_UID);
    if (fm.fileExists(CACHE)) fm.remove(CACHE);
    await info('ログアウトしました');
  }
}

async function login() {
  const a = new Alert();
  a.title = 'よてい にログイン';
  a.message = 'アプリと同じメールアドレスとパスワードを入れてください。パスワードは保存されません。';
  a.addTextField('メールアドレス');
  a.addSecureTextField('パスワード');
  a.addAction('ログイン');
  a.addCancelAction('キャンセル');
  if ((await a.presentAlert()) === -1) return false;
  const email = a.textFieldValue(0).trim(), password = a.textFieldValue(1);
  try {
    const r = await post(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_API_KEY}`,
      { email, password, returnSecureToken: true });
    const look = await post(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`, { idToken: r.idToken });
    if (!look.users?.[0]?.emailVerified) throw new Error('メール確認がまだです。アプリで確認を済ませてください');
    Keychain.set(KC_TOKEN, r.refreshToken);
    Keychain.set(KC_UID, r.localId);
    return true;
  } catch (e) {
    await info(`ログインできませんでした\n${e.message}`);
    return false;
  }
}

async function info(msg) {
  const a = new Alert();
  a.message = msg;
  a.addAction('OK');
  await a.presentAlert();
}

// ================= 通信 =================
async function post(url, body, headers = {}, form = false) {
  const r = new Request(url);
  r.method = 'POST';
  r.headers = { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', ...headers };
  r.body = form ? body : JSON.stringify(body);
  return parse(r, await r.loadString());
}
async function get(url, headers) {
  const r = new Request(url);
  r.headers = headers;
  return parse(r, await r.loadString());
}
function parse(r, text) {
  let j = null;
  try { j = text ? JSON.parse(text) : {}; } catch { /* JSON でない応答 */ }
  const code = r.response?.statusCode || 0;
  if (code >= 400 || !j) {
    const m = j?.error?.message || j?.error?.status || `通信エラー(${code})`;
    const ja = {
      INVALID_LOGIN_CREDENTIALS: 'メールアドレスかパスワードが違います',
      EMAIL_NOT_FOUND: 'メールアドレスかパスワードが違います',
      INVALID_PASSWORD: 'メールアドレスかパスワードが違います',
      TOO_MANY_ATTEMPTS_TRY_LATER: '試行回数が多すぎます。しばらく待ってからもう一度',
      USER_DISABLED: 'このアカウントは使えません',
      TOKEN_EXPIRED: 'ログインの期限が切れました。もう一度ログインしてください',
      INVALID_REFRESH_TOKEN: 'ログインの期限が切れました。もう一度ログインしてください',
    };
    const err = new Error(ja[String(m).split(' ')[0]] || m);
    err.code = code;
    throw err;
  }
  return j;
}

// 保存した合い鍵から、そのとき使える鍵(ID トークン)をもらう
async function idToken() {
  const rt = Keychain.get(KC_TOKEN);
  let j;
  try {
    j = await post(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`,
      `grant_type=refresh_token&refresh_token=${encodeURIComponent(rt)}`, {}, true);
  } catch (e) {
    if (e.code >= 400 && e.code < 500) e.auth = true; // 合い鍵が無効(パスワード変更など)
    throw e;
  }
  if (j.refresh_token && j.refresh_token !== rt) Keychain.set(KC_TOKEN, j.refresh_token);
  return { token: j.id_token, uid: j.user_id || Keychain.get(KC_UID) };
}

const OPS = { '>=': 'GREATER_THAN_OR_EQUAL', '<=': 'LESS_THAN_OR_EQUAL', 'array-contains': 'ARRAY_CONTAINS' };
const where = (field, op, v) => ({ fieldFilter: { field: { fieldPath: field }, op: OPS[op], value: { stringValue: v } } });
async function query(H, parent, collectionId, filters, limit) {
  const q = { from: [{ collectionId }], where: filters.length === 1 ? filters[0] : { compositeFilter: { op: 'AND', filters } } };
  if (limit) q.limit = limit;
  const rows = await post(`${FS}${parent ? '/' + parent : ''}:runQuery`, { structuredQuery: q }, H);
  return (Array.isArray(rows) ? rows : []).filter((r) => r.document).map((r) => docOf(r.document));
}
async function list(H, path) {
  const j = await get(`${FS}/${path}?pageSize=300`, H);
  return (j.documents || []).map(docOf);
}
function decVal(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('mapValue' in v) return decFields(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decVal);
  return null;
}
const decFields = (f) => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, decVal(v)]));
const docOf = (d) => ({ ...decFields(d.fields), _id: d.name.split('/').pop() });

// 予定・記念日を読む(アプリと同じデータを、本人の権限で読むだけ)
async function fetchData() {
  const { token, uid } = await idToken();
  const H = { Authorization: `Bearer ${token}` };
  const today = ymd(new Date());
  const range = [where('startDate', '>=', addDays(today, -14)), where('startDate', '<=', addDays(today, 7))];
  const [profile, couples] = await Promise.all([
    get(`${FS}/users/${uid}`, H).then(docOf).catch(() => null),
    query(H, '', 'couples', [where('members', 'array-contains', uid)], 1),
  ]);
  const couple = couples[0] || null;
  const [priv, shared, myAnn, ann] = await Promise.all([
    query(H, `users/${uid}`, 'events', range),
    couple ? query(H, `couples/${couple._id}`, 'events', range) : [],
    list(H, `users/${uid}/anniversaries`),
    couple ? list(H, `couples/${couple._id}/anniversaries`) : [],
  ]);
  // 自分の「予定ありのみ」は共有側の目隠しデータと本体が両方あるので本体だけ使う
  const privIds = new Set(priv.map((e) => e.id || e._id));
  const events = [...shared.filter((e) => !(e.visibility === 'busy' && e.owner === uid && privIds.has(e.id || e._id))), ...priv];
  return {
    uid, fetchedAt: Date.now(), events, annivs: [...myAnn, ...ann],
    me: profile ? { name: profile.name, color: profile.color } : null,
    profiles: couple?.profiles || {}, paired: !!couple,
  };
}

async function loadData() {
  try {
    const d = await fetchData();
    fm.writeString(CACHE, JSON.stringify(d));
    return d;
  } catch (e) {
    console.log(`[yotei] ${e.message}`);
    if (!e.auth && fm.fileExists(CACHE)) {
      try { return { ...JSON.parse(fm.readString(CACHE)), stale: e.message }; } catch { /* 壊れたキャッシュ */ }
    }
    throw e;
  }
}

// ================= 予定の整理 =================
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); };
const fmtDate = (s) => { const d = parseYmd(s); return `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`; };
const isColor = (c) => /^#[0-9a-fA-F]{6}$/.test(c || '');
// タップ先: 日付つきはその日のカレンダー、なしはホーム(app.js の openLink が読む)
const link = (day) => `${APP_URL}#${day ? `day=${day}` : 'home'}`;

function colorOf(d, owner) {
  if (owner === 'both') return BOTH;
  const p = d.profiles?.[owner] || (owner === d.uid ? d.me : null);
  return isColor(p?.color) ? p.color : '#94a3b8';
}
const titleOf = (d, e) => (e.visibility === 'busy' && e.owner !== d.uid ? '予定あり' : e.title || '(タイトルなし)');
function timeOf(e, day) {
  if (e.allDay) return '終日';
  if (e.startDate < day) return e.endDate === day && e.endTime ? `〜${e.endTime}` : '終日';
  return e.startTime || '未定';
}
// 今日のうち、もう終わった予定(薄く表示し、入りきらないときは先に省く)
function isPast(e, day, now) {
  if (day !== ymd(now) || e.allDay || (e.endDate || e.startDate) > day) return false;
  const end = e.endTime || e.startTime;
  return !!end && end <= hm(now);
}
function itemsOn(d, day, now) {
  const evs = d.events
    .filter((e) => e.startDate <= day && (e.endDate || e.startDate) >= day)
    .sort((a, b) => (!!b.allDay - !!a.allDay) || String(a.startTime || '').localeCompare(String(b.startTime || '')))
    .map((e) => ({ time: timeOf(e, day), title: titleOf(d, e), color: colorOf(d, e.owner), past: isPast(e, day, now), e }));
  const ann = d.annivs
    .filter((a) => a.date && (a.yearly ? a.date.slice(5) === day.slice(5) && day >= a.date : a.date === day))
    .map((a) => ({ time: '記念日', title: a.title, color: ANNIV, past: false }));
  return [...ann, ...evs];
}
// max 行に収める。あふれたら終わった予定から省き、それでも多ければ「ほか○件」
function fit(items, max) {
  let list = [...items];
  while (list.length > max && list.some((x) => x.past)) list.splice(list.findIndex((x) => x.past), 1);
  if (list.length > max) return { rows: list.slice(0, max - 1), more: items.length - (max - 1) };
  return { rows: list, more: 0 };
}

// ================= ウィジェット =================
async function buildWidget(family) {
  const w = new ListWidget();
  const now = new Date();
  const today = ymd(now);
  if (!Keychain.contains(KC_TOKEN)) return message(w, family, 'Scriptable でこのスクリプトを一度開いて、ログインしてください');
  let d;
  try {
    d = await loadData();
  } catch (e) {
    return message(w, family, e.auth ? 'ログインし直してください(Scriptable でこのスクリプトを開いて「ログアウト」→ もう一度ログイン)' : `読み込めませんでした\n${e.message}`);
  }
  const todayItems = itemsOn(d, today, now);
  w.refreshAfterDate = nextRefresh(d, today, now);
  w.url = link(); // 下で日付ごとのタップ先を決めた部分以外はホームを開く

  if (family === 'accessoryInline') {
    const next = todayItems.find((x) => !x.past);
    w.addText(next ? `${next.time} ${next.title}` : '今日の予定なし');
    return w;
  }
  if (family === 'accessoryCircular') {
    w.addAccessoryWidgetBackground = true;
    const left = todayItems.filter((x) => !x.past && x.e).length;
    const s = w.addStack();
    s.layoutVertically();
    s.centerAlignContent();
    center(s, '今日', Font.mediumSystemFont(10));
    center(s, String(left), Font.boldSystemFont(22));
    center(s, '件', Font.mediumSystemFont(10));
    return w;
  }
  if (family === 'accessoryRectangular') {
    const rest = todayItems.filter((x) => !x.past);
    const count = rest.filter((x) => x.e).length; // 記念日は数えない(丸形と同じ数え方)
    const head = w.addText(count ? `今日 ${count}件` : rest.length ? '今日は記念日' : '今日の予定なし');
    head.font = Font.boldSystemFont(13);
    const lines = rest.length ? rest : itemsOn(d, addDays(today, 1), now).map((x) => ({ ...x, time: `明日 ${x.time}` }));
    for (const x of lines.slice(0, 2)) {
      const t = w.addText(`${x.time} ${x.title}`);
      t.font = Font.systemFont(12);
      t.lineLimit = 1;
    }
    return w;
  }

  w.backgroundColor = C.bg;
  w.setPadding(14, 14, 12, 14);
  if (family === 'small') {
    header(w, `今日 ${fmtDate(today)}`, d);
    w.addSpacer(6);
    rows(w, todayItems, 4, { size: 12 });
    w.addSpacer();
  } else if (family === 'medium') {
    const cols = w.addStack();
    cols.layoutHorizontally();
    cols.topAlignContent();
    cols.spacing = 12;
    for (const [label, day] of [['今日', today], ['明日', addDays(today, 1)]]) {
      const col = cols.addStack();
      col.layoutVertically();
      col.size = new Size(140, 0); // 2列の幅をそろえる(高さは自動)
      col.url = link(day);
      header(col, `${label} ${fmtDate(day)}`, day === today ? d : null, day !== today);
      col.addSpacer(6);
      rows(col, itemsOn(d, day, now), 4, { size: 12 });
      col.addSpacer();
    }
    w.addSpacer();
  } else {
    const t = w.addText(`${parseYmd(today).getMonth() + 1}月${parseYmd(today).getDate()}日(${WD[now.getDay()]})`);
    t.font = Font.boldSystemFont(20);
    t.textColor = C.text;
    w.addSpacer(4);
    header(w, '今日の予定', d);
    w.addSpacer(4);
    rows(w, todayItems, 5, { size: 13, urlOf: () => link(today) });
    w.addSpacer(10);
    header(w, 'これから1週間', null, true);
    w.addSpacer(4);
    const up = [];
    for (let i = 1; i <= 7; i++) {
      const day = addDays(today, i);
      for (const x of itemsOn(d, day, now)) if (x.e ? x.e.startDate === day : true) up.push({ ...x, day, date: fmtDate(day) });
    }
    rows(w, up, 5, { size: 13, showDate: true, urlOf: (x) => link(x.day) });
    w.addSpacer();
  }
  return w;
}

function header(parent, text, d, muted = false) {
  const s = parent.addStack();
  s.layoutHorizontally();
  s.centerAlignContent();
  const t = s.addText(text);
  t.font = Font.semiboldSystemFont(13);
  t.textColor = muted ? C.muted : C.accent;
  t.lineLimit = 1;
  s.addSpacer();
  if (d?.stale) {
    const x = s.addText('更新できず');
    x.font = Font.mediumSystemFont(10);
    x.textColor = C.warn;
  }
}

function rows(parent, items, max, { size = 13, showDate = false, urlOf = null } = {}) {
  if (!items.length) {
    const t = parent.addText('予定はありません');
    t.font = Font.systemFont(size);
    t.textColor = C.muted;
    return;
  }
  const { rows: list, more } = fit(items, max);
  for (const [i, x] of list.entries()) {
    if (i) parent.addSpacer(3);
    const r = parent.addStack();
    r.layoutHorizontally();
    r.centerAlignContent();
    r.spacing = 5;
    if (urlOf) r.url = urlOf(x); // 行ごとのタップ先(中・大のウィジェットだけ効く)
    const bar = r.addStack();
    bar.size = new Size(3, size + 3);
    bar.cornerRadius = 1.5;
    bar.backgroundColor = new Color(x.color, x.past ? 0.4 : 1);
    if (showDate) {
      const ds = r.addText(x.date);
      ds.font = Font.mediumSystemFont(size - 2);
      ds.textColor = C.muted;
    }
    const tw = r.addStack();
    tw.size = new Size(size * 3, 0);
    const tt = tw.addText(x.time);
    tt.font = Font.mediumSystemFont(size - 2);
    tt.textColor = C.muted;
    tt.lineLimit = 1;
    tt.minimumScaleFactor = 0.7;
    const ti = r.addText(x.title);
    ti.font = Font.semiboldSystemFont(size);
    ti.textColor = C.text;
    ti.lineLimit = 1;
    if (x.past) { tt.textOpacity = 0.5; ti.textOpacity = 0.5; }
  }
  if (more) {
    parent.addSpacer(3);
    const t = parent.addText(`ほか${more}件`);
    t.font = Font.mediumSystemFont(size - 2);
    t.textColor = C.muted;
  }
}

function center(stack, text, font) {
  const row = stack.addStack();
  row.addSpacer();
  const t = row.addText(text);
  t.font = font;
  row.addSpacer();
}

function message(w, family, msg) {
  if (family.startsWith('accessory')) {
    w.addText(family === 'accessoryInline' ? 'よてい: 要ログイン' : `よてい\n${msg}`).font = Font.systemFont(11);
    return w;
  }
  w.backgroundColor = C.bg;
  w.setPadding(14, 14, 14, 14);
  const t = w.addText('よてい');
  t.font = Font.boldSystemFont(14);
  t.textColor = C.accent;
  w.addSpacer(6);
  const m = w.addText(msg);
  m.font = Font.systemFont(12);
  m.textColor = C.text;
  w.addSpacer();
  return w;
}

// 次に表示が変わる時刻(予定の開始・終了、日付が変わるとき)。iOS が実際に更新するのはこれ以降のどこか
function nextRefresh(d, today, now) {
  let next = new Date(now.getTime() + 30 * 60e3);
  const midnight = parseYmd(addDays(today, 1));
  if (midnight < next) next = midnight;
  for (const e of d.events) {
    if (e.allDay || e.startDate !== today) continue;
    for (const t of [e.startTime, e.endTime]) {
      if (!/^\d{2}:\d{2}$/.test(t || '')) continue;
      const at = parseYmd(today);
      at.setHours(Number(t.slice(0, 2)), Number(t.slice(3, 5)), 0, 0);
      if (at > now && at < next) next = at;
    }
  }
  return next;
}

// ================= 起動(関数や定数をすべて読み込んだあとに動かす) =================
if (config.runsInWidget) {
  Script.setWidget(await buildWidget(config.widgetFamily || 'small'));
} else {
  await appMenu();
}
Script.complete();

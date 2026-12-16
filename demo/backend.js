// GitHub Pages 用デモ版のサーバー代わり。
// GitHub Pages では PHP が動かないので、public/index.php と src/*.php がしていることを
// このファイルがブラウザの中でまねる。データはこのブラウザの localStorage にだけ置き、どこにも送らない。
//
// しくみ: window.fetch を差し替え、api/ へのリクエストだけをここで処理して Response を返す。
// それ以外（css・js など）は本物の fetch に回す。画面側の JS は本番と同じものを使う。
//
// ページの先頭で <script src="demo/backend.js" data-page="login|register|admin"> として読み込む
// （ふつうの script なので、type="module" の画面の JS より先に動く）。
(function () {
  'use strict';

  const script = document.currentScript;
  const PAGE = (script && script.dataset.page) || '';
  // docs/ の場所（GitHub Pages ではリポジトリ名のサブパスになる）。demo/backend.js の1つ上
  const BASE_URL = new URL('../', script ? script.src : window.location.href);
  const API_PREFIX = BASE_URL.pathname + 'api/';
  const PAGE_URLS = { login: 'index.html', register: 'register.html', admin: 'admin.html' };

  // 本番の画面（device.js の rpos.）とは別の接頭辞にする
  const DB_KEY = 'rpos-demo.db.v1';
  const SESSION_KEY = 'rpos-demo.session.v1';

  const ROLES = ['staff', 'admin'];
  const MODES = ['normal', 'pro'];
  const LOGIN_ID_PATTERN = /^[A-Za-z0-9._-]{3,32}$/;
  const TOKEN_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
  const MIN_PASSWORD_LENGTH = 10;
  const MAX_PASSWORD_LENGTH = 72;
  const LOCKOUT_MS = 15 * 60 * 1000;
  const MAX_FAILED_PER_LOGIN_ID = 5;
  const MAX_ITEMS = 50;
  const MAX_QUANTITY = 99;
  const MAX_RECEIVED_AMOUNT = 1000000;
  const MAX_UNIT_PRICE = 100000;
  const MAX_PRICE = 100000;
  const OFFLINE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const OFFLINE_MAX_FUTURE_MS = 10 * 60 * 1000;
  const MAX_ISSUE_BODY = 1000;
  const CONFLICT_MESSAGE = 'この会計はほかの操作で更新されています。読み直してからやり直してください';
  const CATEGORY_ORDER = { 'フード': 0, 'ドリンク': 1, 'デザート': 2 };

  // デモのログイン情報（ログイン画面にも表示する）。本番の初期値とは関係ない
  const DEMO_PASSWORD = 'password1234';
  const DEMO_USERS = [
    { login_id: 'admin', display_name: '管理者', role: 'admin' },
    { login_id: 'staff', display_name: 'スタッフ', role: 'staff' },
  ];
  const SEED_MENU_ITEMS = [
    ['唐揚げ', 500, 'フード'],
    ['フランクフルト', 400, 'フード'],
    ['焼きそば', 600, 'フード'],
    ['たこ焼き', 500, 'フード'],
    ['ポテト', 400, 'フード'],
    ['生ビール', 600, 'ドリンク'],
    ['ソフトドリンク', 300, 'ドリンク'],
    ['ウーロン茶', 300, 'ドリンク'],
    ['かき氷', 400, 'デザート'],
  ];

  class HttpError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }
  const bad = (message) => new HttpError(400, message);

  // ---------- 保存 ----------

  const now = () => new Date().toISOString();

  function randomHex(bytes) {
    return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function hashPassword(password, salt) {
    const data = new TextEncoder().encode(salt + ':' + password);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function makeUser(db, { login_id, display_name, role, password }) {
    const salt = randomHex(16);
    const user = {
      id: ++db.seq.users,
      login_id,
      display_name,
      role,
      salt,
      password_hash: await hashPassword(password, salt),
      version: randomHex(16),
      active: true,
      created_at: now(),
      updated_at: now(),
      last_login_at: null,
    };
    db.users.push(user);
    return user;
  }

  async function createSeedDb() {
    const db = {
      seq: { menu: 0, orders: 0, revisions: 0, issues: 0, comments: 0, users: 0 },
      menu: [],
      orders: [],
      revisions: [],
      issues: [],
      comments: [],
      users: [],
      attempts: [],
    };
    SEED_MENU_ITEMS.forEach(([name, price, category]) => {
      db.menu.push({ id: ++db.seq.menu, name, price, category, is_soldout: 0 });
    });
    for (const u of DEMO_USERS) {
      await makeUser(db, { ...u, password: DEMO_PASSWORD });
    }
    return db;
  }

  function readJson(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? null : JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function writeJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      throw new HttpError(500, 'このブラウザにデモのデータを保存できませんでした');
    }
  }

  let dbPromise = null;
  function loadDb() {
    const stored = readJson(DB_KEY);
    if (stored && stored.seq && Array.isArray(stored.users) && stored.users.length > 0) {
      return Promise.resolve(stored);
    }
    if (!dbPromise) {
      dbPromise = createSeedDb().then((db) => {
        writeJson(DB_KEY, db);
        dbPromise = null;
        return db;
      });
    }
    return dbPromise;
  }

  const saveDb = (db) => writeJson(DB_KEY, db);

  function resetDemo() {
    localStorage.removeItem(DB_KEY);
    localStorage.removeItem(SESSION_KEY);
    // 画面側（device.js）が置いた、デモの未送信キュー・メニューの控え・設定も消す
    Object.keys(localStorage)
      .filter((k) => k.startsWith('rpos.'))
      .forEach((k) => localStorage.removeItem(k));
  }

  // ---------- ログイン ----------

  function readSession() {
    const s = readJson(SESSION_KEY);
    return s && typeof s.user_id === 'number' ? s : null;
  }

  // ログイン中の人。無効化・役割変更・パスワード変更（version が変わる）があればログアウト扱い
  function currentUser(db) {
    const s = readSession();
    if (!s) return null;
    const user = db.users.find((u) => u.id === s.user_id);
    if (!user || !user.active || user.version !== s.version || user.role !== s.role) {
      localStorage.removeItem(SESSION_KEY);
      return null;
    }
    return user;
  }

  function startSession(user) {
    writeJson(SESSION_KEY, { user_id: user.id, role: user.role, version: user.version, csrf_token: randomHex(16) });
  }

  function isLockedOut(db, loginId) {
    const since = Date.now() - LOCKOUT_MS;
    const id = loginId.toLowerCase();
    db.attempts = db.attempts.filter((a) => a.at > since);
    return db.attempts.filter((a) => a.login_id === id).length >= MAX_FAILED_PER_LOGIN_ID;
  }

  function recordFailure(db, loginId) {
    db.attempts.push({ login_id: loginId.toLowerCase(), at: Date.now() });
  }

  async function verifyPassword(user, password) {
    return typeof password === 'string' && (await hashPassword(password, user.salt)) === user.password_hash;
  }

  // ---------- メニュー ----------

  function sortedMenu(db) {
    const rank = (c) => (c in CATEGORY_ORDER ? CATEGORY_ORDER[c] : 3);
    return [...db.menu].sort((a, b) => rank(a.category) - rank(b.category) || a.id - b.id).map((m) => ({ ...m }));
  }

  function validateLabel(value, field, max) {
    if (typeof value !== 'string' || value.trim() === '') throw bad(`${field} must be a non-empty string`);
    value = value.trim();
    if (/\p{Cc}/u.test(value)) throw bad(`${field} contains invalid characters`);
    if ([...value].length > max) throw bad(`${field} must be at most ${max} characters`);
    return value;
  }

  function validatePrice(price) {
    if (!Number.isInteger(price) || price <= 0 || price > MAX_PRICE) {
      throw bad(`price must be an integer between 1 and ${MAX_PRICE}`);
    }
    return price;
  }

  function createMenuItem(db, input) {
    const name = validateLabel(input.name, 'name', 50);
    const price = validatePrice(input.price);
    const category = validateLabel(input.category, 'category', 30);
    let soldout = false;
    if ('is_soldout' in input) {
      if (typeof input.is_soldout !== 'boolean') throw bad('is_soldout must be a boolean');
      soldout = input.is_soldout;
    }
    const item = { id: ++db.seq.menu, name, price, category, is_soldout: soldout ? 1 : 0 };
    db.menu.push(item);
    return { ...item };
  }

  function updateMenuItem(db, id, input) {
    const item = db.menu.find((m) => m.id === id);
    const patch = {};
    if ('name' in input) patch.name = validateLabel(input.name, 'name', 50);
    if ('price' in input) patch.price = validatePrice(input.price);
    if ('category' in input) patch.category = validateLabel(input.category, 'category', 30);
    if ('is_soldout' in input) {
      if (typeof input.is_soldout !== 'boolean') throw bad('is_soldout must be a boolean');
      patch.is_soldout = input.is_soldout ? 1 : 0;
    }
    if (Object.keys(patch).length === 0) throw bad('no updatable fields provided');
    if (!item) return null;
    Object.assign(item, patch);
    return { ...item };
  }

  function deleteMenuItem(db, id) {
    if (!db.menu.some((m) => m.id === id)) return false;
    if (db.orders.some((o) => o.items.some((i) => i.menu_item_id === id))) {
      throw bad('この商品は過去の注文で使用されているため削除できません。品切れ設定をご利用ください。');
    }
    db.menu = db.menu.filter((m) => m.id !== id);
    return true;
  }

  // ---------- 会計 ----------

  function orderView(db, o) {
    const issues = db.issues.filter((i) => i.order_id === o.id);
    const creator = o.created_user_id === null ? null : db.users.find((u) => u.id === o.created_user_id);
    return {
      id: o.id,
      created_at: o.created_at,
      updated_at: o.updated_at,
      total: o.total,
      received_amount: o.received_amount,
      change_amount: o.change_amount,
      status: o.status,
      mode: o.mode,
      device_id: o.device_id,
      created_user_id: o.created_user_id,
      created_by: creator ? creator.display_name : null,
      client_uuid: o.client_uuid,
      revision: o.revision,
      bookmarked: o.bookmarked,
      offline: o.offline,
      items: o.items.map((i) => {
        const menu = db.menu.find((m) => m.id === i.menu_item_id);
        return { menu_item_id: i.menu_item_id, name: menu ? menu.name : '', price: i.unit_price, quantity: i.quantity };
      }),
      issues: { total: issues.length, open: issues.filter((i) => i.status === 'open').length },
    };
  }

  function sortOrders(orders) {
    return [...orders].sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id - b.id));
  }

  const findOrder = (db, id) => db.orders.find((o) => o.id === id) || null;

  function jstDate(iso) {
    return new Date(Date.parse(iso) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  function ordersByDateRange(db, from, to, statuses) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      throw bad('from/to must be in YYYY-MM-DD format');
    }
    if (from > to) throw bad('from must not be after to');
    return sortOrders(
      db.orders.filter((o) => {
        const d = jstDate(o.created_at);
        return d >= from && d <= to && (!statuses || statuses.includes(o.status));
      })
    ).map((o) => orderView(db, o));
  }

  function validateToken(value, field, optional) {
    if ((value === null || value === undefined) && optional) return null;
    if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) throw bad(`${field} is invalid`);
    return value;
  }

  function resolveItems(db, items, existingPrices, offline, mismatches) {
    if (!Array.isArray(items) || items.length === 0) throw bad('items must be a non-empty array');
    if (items.length > MAX_ITEMS) throw bad(`items must contain at most ${MAX_ITEMS} entries`);
    const resolved = new Map();
    for (const entry of items) {
      const isObj = entry && typeof entry === 'object';
      const id = isObj ? entry.menu_item_id : null;
      const qty = isObj ? entry.quantity : null;
      if (!Number.isInteger(id) || id <= 0) throw bad('menu_item_id must be a positive integer');
      if (resolved.has(id)) throw bad('同じ商品が2行あります。1行にまとめてください');
      const menu = db.menu.find((m) => m.id === id);
      if (!menu) throw bad(`menu_item_id ${id} not found`);
      if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_QUANTITY) throw bad(`invalid quantity for menu_item_id ${id}`);

      let unitPrice;
      if (existingPrices.has(id)) {
        unitPrice = existingPrices.get(id);
      } else if (offline) {
        const sent = entry.unit_price;
        if (!Number.isInteger(sent) || sent <= 0 || sent > MAX_UNIT_PRICE) throw bad(`invalid unit_price for menu_item_id ${id}`);
        unitPrice = sent;
        if (sent !== menu.price) mismatches.push({ name: menu.name, sent, menu: menu.price });
      } else {
        if (menu.is_soldout) throw bad(`${menu.name} は品切れです`);
        unitPrice = menu.price;
      }
      resolved.set(id, { menu_item_id: id, quantity: qty, unit_price: unitPrice });
    }
    return [...resolved.values()];
  }

  const sumTotal = (items) => items.reduce((s, i) => s + i.unit_price * i.quantity, 0);

  function validateReceived(value, total) {
    if (!Number.isInteger(value) || value < total || value > MAX_RECEIVED_AMOUNT) {
      throw bad('received_amount must be an integer >= total');
    }
    return value;
  }

  function offlineTimestamp(value) {
    if (typeof value !== 'string' || value.length > 40) return null;
    const at = Date.parse(value);
    if (Number.isNaN(at)) return null;
    const diff = Date.now() - at;
    if (diff > OFFLINE_MAX_AGE_MS || diff < -OFFLINE_MAX_FUTURE_MS) return null;
    return new Date(at).toISOString();
  }

  function snapshot(view) {
    return {
      status: view.status,
      total: view.total,
      received_amount: view.received_amount,
      change_amount: view.change_amount,
      items: view.items,
    };
  }

  function recordRevision(db, before, after, reason, actor) {
    db.revisions.push({
      id: ++db.seq.revisions,
      order_id: after.id,
      revision: after.revision,
      reason,
      before: snapshot(before),
      after: snapshot(after),
      actor_role: actor.role,
      actor_user_id: actor.user_id,
      actor_name: actor.name,
      created_at: now(),
    });
  }

  function createOrder(db, input, actor) {
    const clientUuid = validateToken(input.client_uuid, 'client_uuid', true);
    if (clientUuid !== null) {
      const existing = db.orders.find((o) => o.client_uuid === clientUuid);
      if (existing) return { order: orderView(db, existing), created: false, mismatches: [] };
    }
    const mode = input.mode === undefined ? 'normal' : input.mode;
    if (!MODES.includes(mode)) throw bad('mode must be normal or pro');
    const offline = input.offline === true;

    const mismatches = [];
    const items = resolveItems(db, input.items, new Map(), offline, mismatches);
    const total = sumTotal(items);
    const received = mode === 'pro' && !('received_amount' in input) ? total : validateReceived(input.received_amount, total);
    const createdAt = (offline && offlineTimestamp(input.client_created_at)) || now();

    const order = {
      id: ++db.seq.orders,
      created_at: createdAt,
      updated_at: now(),
      total,
      received_amount: received,
      change_amount: received - total,
      status: 'completed',
      mode,
      client_uuid: clientUuid,
      device_id: actor.device_id,
      created_role: actor.role,
      created_user_id: actor.user_id,
      offline,
      revision: 1,
      bookmarked: false,
      items,
    };
    db.orders.push(order);
    return { order: orderView(db, order), created: true, mismatches };
  }

  function assertRevision(order, expected) {
    if (!Number.isInteger(expected)) throw bad('revision must be an integer');
    if (expected !== order.revision) throw new HttpError(409, CONFLICT_MESSAGE);
  }

  function updateOrder(db, order, input, actor, reason) {
    if (!['in_checkout', 'edit'].includes(reason)) throw bad('invalid reason');
    if (order.status !== 'completed') throw bad('取消済みの会計は修正できません');
    assertRevision(order, input.revision);
    const before = orderView(db, order);
    const existing = new Map(order.items.map((i) => [i.menu_item_id, i.unit_price]));
    const items = resolveItems(db, input.items, existing, false, []);
    const total = sumTotal(items);
    const received =
      order.mode === 'pro' && !('received_amount' in input) ? total : validateReceived(input.received_amount, total);
    Object.assign(order, {
      items,
      total,
      received_amount: received,
      change_amount: received - total,
      revision: order.revision + 1,
      updated_at: now(),
    });
    const after = orderView(db, order);
    recordRevision(db, before, after, reason, actor);
    return after;
  }

  function cancelOrder(db, order, actor, expectedRevision) {
    if (order.status === 'cancelled') throw bad(`order ${order.id} cannot be cancelled from status 'cancelled'`);
    if (expectedRevision !== null && expectedRevision !== undefined) assertRevision(order, expectedRevision);
    const before = orderView(db, order);
    Object.assign(order, { status: 'cancelled', revision: order.revision + 1, updated_at: now() });
    const after = orderView(db, order);
    recordRevision(db, before, after, 'cancel', actor);
    return after;
  }

  function isLatestForUser(db, orderId, userId) {
    const mine = db.orders.filter((o) => o.created_user_id === userId);
    return mine.length > 0 && Math.max(...mine.map((o) => o.id)) === orderId;
  }

  // ---------- 問題報告 ----------

  function issueView(db, issue, withComments) {
    const comments = db.comments.filter((c) => c.issue_id === issue.id);
    const view = {
      id: issue.id,
      order_id: issue.order_id,
      kind: issue.kind,
      status: issue.status,
      body: issue.body,
      author_role: issue.author_role,
      author_name: issue.author_name,
      created_at: issue.created_at,
      closed_at: issue.closed_at,
      comment_count: comments.length,
    };
    if (withComments) {
      view.comments = comments.map((c) => ({
        id: c.id,
        body: c.body,
        author_role: c.author_role,
        author_name: c.author_name,
        created_at: c.created_at,
      }));
    }
    return view;
  }

  function validateBody(body) {
    if (typeof body !== 'string' || body.trim() === '') throw bad('内容を入力してください');
    body = body.replace(/\r\n/g, '\n').trim();
    if (/[\x00-\x08\x0B-\x1F\x7F]/.test(body)) throw bad('使えない文字が含まれています');
    if ([...body].length > MAX_ISSUE_BODY) throw bad(`内容は${MAX_ISSUE_BODY}文字以内にしてください`);
    return body;
  }

  function insertIssue(db, orderId, kind, body, actor) {
    const issue = {
      id: ++db.seq.issues,
      order_id: orderId,
      kind,
      status: 'open',
      body,
      author_role: actor.role,
      author_user_id: actor.user_id,
      author_name: actor.name,
      created_at: now(),
      closed_at: null,
    };
    db.issues.push(issue);
    return issueView(db, issue, true);
  }

  // ---------- アカウント ----------

  function userView(u) {
    return {
      id: u.id,
      login_id: u.login_id,
      display_name: u.display_name,
      role: u.role,
      active: u.active,
      created_at: u.created_at,
      last_login_at: u.last_login_at,
    };
  }

  const findByLoginId = (db, loginId) => db.users.find((u) => u.login_id.toLowerCase() === loginId.toLowerCase()) || null;

  function validateLoginId(loginId) {
    if (typeof loginId !== 'string' || !LOGIN_ID_PATTERN.test(loginId)) {
      throw bad('ID は半角英数字と . _ - で3〜32文字にしてください');
    }
    return loginId;
  }

  function validateRole(role) {
    if (!ROLES.includes(role)) throw bad('役割は staff か admin です');
    return role;
  }

  function validateDisplayName(name) {
    if (typeof name !== 'string' || name.trim() === '') throw bad('表示名を入力してください');
    name = name.trim();
    if (/\p{Cc}/u.test(name) || [...name].length > 20) throw bad('表示名は20文字以内にしてください');
    return name;
  }

  function validatePassword(password, loginId) {
    if (typeof password !== 'string') throw bad('パスワードを入力してください');
    const length = new TextEncoder().encode(password).length;
    if (length < MIN_PASSWORD_LENGTH || length > MAX_PASSWORD_LENGTH) {
      throw bad(`パスワードは${MIN_PASSWORD_LENGTH}〜${MAX_PASSWORD_LENGTH}文字（半角）にしてください`);
    }
    if (password.toLowerCase().includes(loginId.toLowerCase())) throw bad('パスワードに ID を含めないでください');
    return password;
  }

  async function createUser(db, input) {
    const loginId = validateLoginId(input.login_id);
    if (findByLoginId(db, loginId)) throw bad('この ID はすでに使われています');
    const role = validateRole(input.role);
    const displayName = validateDisplayName(input.display_name === undefined ? loginId : input.display_name);
    const password = validatePassword(input.password, loginId);
    return userView(await makeUser(db, { login_id: loginId, display_name: displayName, role, password }));
  }

  async function updateUser(db, id, input, actingUserId) {
    const user = db.users.find((u) => u.id === id);
    if (!user) return null;
    const patch = {};
    let bump = false;
    if ('display_name' in input) patch.display_name = validateDisplayName(input.display_name);
    if ('role' in input) {
      const role = validateRole(input.role);
      if (role !== user.role) {
        if (actingUserId === id) throw bad('自分の役割は変えられません');
        patch.role = role;
        bump = true;
      }
    }
    if ('active' in input) {
      if (typeof input.active !== 'boolean') throw bad('active must be a boolean');
      if (!input.active && actingUserId === id) throw bad('自分のアカウントは無効にできません');
      if (input.active !== user.active) {
        patch.active = input.active;
        bump = true;
      }
    }
    if ('password' in input) {
      const password = validatePassword(input.password, user.login_id);
      patch.salt = randomHex(16);
      patch.password_hash = await hashPassword(password, patch.salt);
      bump = true;
    }
    if (Object.keys(patch).length === 0) return userView(user);

    const after = { ...user, ...patch };
    const admins = db.users.map((u) => (u.id === id ? after : u)).filter((u) => u.role === 'admin' && u.active);
    if (admins.length === 0) throw bad('有効な管理者が1人もいなくなるため、変更できません');
    if (bump) patch.version = randomHex(16);
    Object.assign(user, patch, { updated_at: now() });
    return userView(user);
  }

  function refreshOwnSession(user) {
    const s = readSession();
    if (s && s.user_id === user.id) writeJson(SESSION_KEY, { ...s, role: user.role, version: user.version });
  }

  // ---------- 売上 ----------

  function salesSummary(db, from, to) {
    const orders = ordersByDateRange(db, from, to, ['completed']);
    const qty = new Map();
    let revenue = 0;
    orders.forEach((o) => {
      revenue += o.total;
      o.items.forEach((i) => qty.set(i.name, (qty.get(i.name) || 0) + i.quantity));
    });
    const items = [...qty.entries()].sort((a, b) => b[1] - a[1]).map(([name, quantity]) => ({ name, quantity }));
    return { from, to, total_revenue: revenue, order_count: orders.length, items };
  }

  function csvCell(value) {
    let s = value === null || value === undefined ? '' : String(value);
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r\t ]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function salesCsv(db, from, to) {
    const statusLabel = { completed: '会計済み', cancelled: '取消済み' };
    const rows = [['注文ID', '日時', 'ステータス', '商品内訳', '合計', '預り金', 'お釣り', 'モード', 'オフライン', '修正回数']];
    ordersByDateRange(db, from, to, null).forEach((o) => {
      rows.push([
        o.id,
        o.created_at,
        statusLabel[o.status] || o.status,
        o.items.map((i) => `${i.name}×${i.quantity}`).join(', '),
        o.total,
        o.received_amount,
        o.change_amount,
        o.mode === 'pro' ? 'プロ' : '通常',
        o.offline ? 'オフライン' : '',
        o.revision - 1,
      ]);
    });
    return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
  }

  // ---------- ルーター（public/index.php と同じ順で判定する） ----------

  async function route(method, path, query, input, headers) {
    const db = await loadDb();
    const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);

    if (path === 'login' && method === 'POST') {
      const role = typeof input.role === 'string' ? input.role : '';
      const loginId = typeof input.login_id === 'string' ? input.login_id.trim() : '';
      const password = typeof input.password === 'string' ? input.password : '';
      if (!ROLES.includes(role) || loginId === '' || loginId.length > 64) {
        throw bad('役割・ID・パスワードを入力してください');
      }
      if (isLockedOut(db, loginId)) {
        saveDb(db);
        throw new HttpError(429, 'ログインの失敗が続いたため、しばらく時間をおいてから再度お試しください');
      }
      const user = findByLoginId(db, loginId);
      if (!user || !user.active || user.role !== role || !(await verifyPassword(user, password))) {
        recordFailure(db, loginId);
        saveDb(db);
        throw new HttpError(401, '役割・ID・パスワードのいずれかが正しくありません');
      }
      db.attempts = db.attempts.filter((a) => a.login_id !== loginId.toLowerCase());
      user.last_login_at = now();
      saveDb(db);
      startSession(user);
      return [200, { role: user.role }];
    }

    const user = currentUser(db);
    if (!user) throw new HttpError(401, 'login required');
    const session = readSession();
    if (mutating && headers.get('X-CSRF-Token') !== session.csrf_token) {
      throw new HttpError(403, 'invalid CSRF token');
    }
    const isAdmin = user.role === 'admin';

    if (path === 'logout' && method === 'POST') {
      localStorage.removeItem(SESSION_KEY);
      return [200, { logged_out: true }];
    }
    if (path === 'session' && method === 'GET') {
      return [
        200,
        {
          role: user.role,
          csrf_token: session.csrf_token,
          user: { id: user.id, login_id: user.login_id, display_name: user.display_name, role: user.role },
        },
      ];
    }
    if (path === 'menu' && method === 'GET') return [200, sortedMenu(db)];
    if (path === 'orders' && method === 'GET') {
      const param = query.get('status');
      const statuses = param === null ? null : param.split(',').map((s) => s.trim()).filter(Boolean);
      const list = statuses && statuses.length ? db.orders.filter((o) => statuses.includes(o.status)) : db.orders;
      return [200, sortOrders(list).map((o) => orderView(db, o))];
    }

    let deviceId = null;
    try {
      deviceId = validateToken(headers.get('X-Device-Id'), 'device id', true);
    } catch {
      throw bad('invalid device id');
    }
    const actor = {
      role: user.role,
      device_id: deviceId,
      user_id: user.id,
      name: `${user.display_name}（${user.login_id}）`,
    };
    const requireOrderWriteAccess = (id) => {
      if (!isAdmin && !isLatestForUser(db, id, user.id)) {
        throw new HttpError(403, 'スタッフが修正・取消できるのは、自分の直前の会計だけです。問題報告で管理者に知らせてください');
      }
    };
    // 書き込んだら保存して返す
    const done = (status, body) => {
      saveDb(db);
      return [status, body];
    };

    if (path === 'account/password' && method === 'PUT') {
      if (isLockedOut(db, user.login_id)) {
        saveDb(db);
        throw new HttpError(429, '失敗が続いたため、しばらく時間をおいてから再度お試しください');
      }
      if (!(await verifyPassword(user, input.current_password))) {
        recordFailure(db, user.login_id);
        saveDb(db);
        throw bad('現在のパスワードが正しくありません');
      }
      await updateUser(db, user.id, { password: input.new_password === undefined ? null : input.new_password }, user.id);
      saveDb(db);
      refreshOwnSession(user);
      return [200, { changed: true }];
    }
    if (path === 'ping' && method === 'GET') return [200, { ok: true, role: user.role }];

    if (path === 'orders' && method === 'POST') {
      const result = createOrder(db, input, actor);
      let order = result.order;
      if (result.mismatches.length) {
        const lines = result.mismatches.map((m) => `・${m.name}: 会計時 ¥${m.sent} / メニュー ¥${m.menu}`);
        const body = `オフライン中の会計で、単価がメニューと違います（会計時の単価で記録しました）。\n${lines.join('\n')}`;
        insertIssue(db, order.id, 'report', [...body].slice(0, MAX_ISSUE_BODY).join(''), {
          role: 'system',
          user_id: null,
          name: 'システム',
        });
        order = orderView(db, findOrder(db, order.id));
      }
      return done(result.created ? 201 : 200, order);
    }

    let m;
    if ((m = path.match(/^orders\/(\d+)$/)) && method === 'PUT') {
      const order = findOrder(db, Number(m[1]));
      if (!order) throw new HttpError(404, 'order not found');
      requireOrderWriteAccess(order.id);
      const reason = input.reason === undefined ? 'edit' : input.reason;
      return done(200, updateOrder(db, order, input, actor, typeof reason === 'string' ? reason : ''));
    }
    if ((m = path.match(/^orders\/(\d+)\/cancel$/)) && method === 'PATCH') {
      const order = findOrder(db, Number(m[1]));
      if (!order) throw new HttpError(404, 'order not found');
      requireOrderWriteAccess(order.id);
      return done(200, cancelOrder(db, order, actor, input.revision));
    }
    if ((m = path.match(/^orders\/(\d+)\/bookmark$/)) && method === 'PATCH') {
      if (typeof input.bookmarked !== 'boolean') throw bad('bookmarked must be a boolean');
      const order = findOrder(db, Number(m[1]));
      if (!order) throw new HttpError(404, 'order not found');
      order.bookmarked = input.bookmarked;
      return done(200, orderView(db, order));
    }
    if ((m = path.match(/^orders\/(\d+)\/revisions$/)) && method === 'GET') {
      const id = Number(m[1]);
      return [
        200,
        db.revisions
          .filter((r) => r.order_id === id)
          .map((r) => ({
            revision: r.revision,
            reason: r.reason,
            before: r.before,
            after: r.after,
            actor_role: r.actor_role,
            actor_name: r.actor_name,
            created_at: r.created_at,
          })),
      ];
    }
    if (path === 'issues' && method === 'GET') {
      const status = query.get('status') || null;
      const orderIdParam = query.get('order_id');
      const orderId = orderIdParam && /^\d+$/.test(orderIdParam) ? Number(orderIdParam) : null;
      if (status !== null && !['open', 'closed'].includes(status)) throw bad('status must be open or closed');
      const list = db.issues
        .filter((i) => (status === null || i.status === status) && (orderId === null || i.order_id === orderId))
        .sort((a, b) => b.id - a.id)
        .slice(0, 500);
      return [200, list.map((i) => issueView(db, i, false))];
    }
    if (path === 'issues' && method === 'POST') {
      if (!Number.isInteger(input.order_id) || !findOrder(db, input.order_id)) throw bad('order not found');
      if (!['report', 'memo'].includes(input.kind)) throw bad('kind must be report or memo');
      return done(201, insertIssue(db, input.order_id, input.kind, validateBody(input.body), actor));
    }
    if ((m = path.match(/^issues\/(\d+)$/)) && method === 'GET') {
      const issue = db.issues.find((i) => i.id === Number(m[1]));
      if (!issue) throw new HttpError(404, 'issue not found');
      return [200, issueView(db, issue, true)];
    }
    if ((m = path.match(/^issues\/(\d+)\/comments$/)) && method === 'POST') {
      const issue = db.issues.find((i) => i.id === Number(m[1]));
      if (!issue) throw new HttpError(404, 'issue not found');
      db.comments.push({
        id: ++db.seq.comments,
        issue_id: issue.id,
        body: validateBody(input.body),
        author_role: actor.role,
        author_user_id: actor.user_id,
        author_name: actor.name,
        created_at: now(),
      });
      return done(201, issueView(db, issue, true));
    }
    if ((m = path.match(/^issues\/(\d+)$/)) && method === 'PATCH') {
      if (!isAdmin) throw new HttpError(403, '解決・再開は管理者だけができます');
      if (!['open', 'closed'].includes(input.status)) throw bad('status must be open or closed');
      const issue = db.issues.find((i) => i.id === Number(m[1]));
      if (!issue) throw new HttpError(404, 'issue not found');
      issue.status = input.status;
      issue.closed_at = input.status === 'closed' ? now() : null;
      return done(200, issueView(db, issue, true));
    }

    // --- 管理者のみ ---
    if (path.startsWith('admin/') && !isAdmin) throw new HttpError(403, 'admin only');

    if (path === 'admin/users' && method === 'GET') {
      const users = [...db.users].sort(
        (a, b) =>
          Number(b.active) - Number(a.active) ||
          (a.role < b.role ? -1 : a.role > b.role ? 1 : 0) ||
          a.login_id.toLowerCase().localeCompare(b.login_id.toLowerCase())
      );
      return [200, users.map(userView)];
    }
    if (path === 'admin/users' && method === 'POST') return done(201, await createUser(db, input));
    if ((m = path.match(/^admin\/users\/(\d+)$/)) && method === 'PATCH') {
      const id = Number(m[1]);
      const patch = { ...input };
      if ('password' in patch && !(await verifyPassword(user, patch.current_password))) {
        recordFailure(db, user.login_id);
        saveDb(db);
        throw bad('あなた（管理者）の現在のパスワードが正しくありません');
      }
      delete patch.current_password;
      const updated = await updateUser(db, id, patch, user.id);
      if (!updated) throw new HttpError(404, 'user not found');
      saveDb(db);
      if (id === user.id) refreshOwnSession(user);
      return [200, updated];
    }
    if (path === 'admin/menu' && method === 'POST') return done(201, createMenuItem(db, input));
    if ((m = path.match(/^admin\/menu\/(\d+)$/)) && method === 'PATCH') {
      const item = updateMenuItem(db, Number(m[1]), input);
      if (!item) throw new HttpError(404, 'menu item not found');
      return done(200, item);
    }
    if ((m = path.match(/^admin\/menu\/(\d+)$/)) && method === 'DELETE') {
      const id = Number(m[1]);
      if (!deleteMenuItem(db, id)) throw new HttpError(404, 'menu item not found');
      return done(200, { deleted: true, id });
    }
    if (path === 'admin/sales' && method === 'GET') {
      return [200, salesSummary(db, query.get('from') || '', query.get('to') || '')];
    }

    throw new HttpError(404, 'not found');
  }

  // ---------- fetch の差し替え ----------

  function jsonResponse(status, data) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const realFetch = window.fetch.bind(window);

  window.fetch = async function demoFetch(input, init = {}) {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input), window.location.href);
    if (url.origin !== window.location.origin || !url.pathname.startsWith(API_PREFIX)) {
      return realFetch(input, init);
    }
    // 端末を機内モードにしたときなどは、本物と同じく「通信できない」にする（オフライン会計を試せる）
    if (!navigator.onLine) throw new TypeError('Failed to fetch');

    const method = (init.method || (request && request.method) || 'GET').toUpperCase();
    const headers = new Headers(init.headers || (request && request.headers) || {});
    let body = init.body;
    if (body === undefined && request) body = await request.text();
    let parsed = {};
    if (typeof body === 'string' && body !== '') {
      try {
        const value = JSON.parse(body);
        if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value;
      } catch {
        parsed = {};
      }
    }
    try {
      const [status, data] = await route(method, url.pathname.slice(API_PREFIX.length), url.searchParams, parsed, headers);
      return jsonResponse(status, data);
    } catch (err) {
      if (err instanceof HttpError) return jsonResponse(err.status, { error: err.message });
      console.error('[demo]', err);
      return jsonResponse(500, { error: 'internal server error' });
    }
  };

  // 売上の「CSVダウンロード」は fetch ではなくリンクなので、クリックを横取りしてここで作る
  document.addEventListener(
    'click',
    async (e) => {
      const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (!a) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname !== API_PREFIX + 'admin/sales/export.csv') return;
      e.preventDefault();
      const db = await loadDb();
      const user = currentUser(db);
      if (!user || user.role !== 'admin') return;
      const from = url.searchParams.get('from') || '';
      const to = url.searchParams.get('to') || '';
      let csv;
      try {
        csv = salesCsv(db, from, to);
      } catch (err) {
        window.alert(err.message);
        return;
      }
      const blobUrl = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = `sales_${from}_${to}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    },
    true
  );

  // ---------- ページの出し分け（サーバーのリダイレクトの代わり） ----------

  function goTo(page) {
    window.location.replace(new URL(PAGE_URLS[page], BASE_URL).href);
  }

  const session = readSession();
  if (PAGE === 'login' && session) {
    // ログイン済みならその人の画面へ。セッションが古いかは画面側の /api/session で確かめられる
    goTo(session.role === 'admin' ? 'admin' : 'register');
  } else if ((PAGE === 'register' || PAGE === 'admin') && !session) {
    goTo('login');
  } else if (PAGE === 'admin' && session.role !== 'admin') {
    goTo('register');
  }

  // ログイン画面に、デモであることとログイン情報を出す
  if (PAGE === 'login') {
    document.addEventListener('DOMContentLoaded', () => {
      const shell = document.querySelector('.login-shell');
      if (!shell) return;
      const card = document.createElement('section');
      card.className = 'card demo-card';
      card.innerHTML = `
        <h2 class="demo-title">デモ版</h2>
        <p class="demo-text">データはこのブラウザの中にだけ保存され、どこにも送られません。</p>
        <div class="demo-accounts">
          <button type="button" class="btn demo-fill" data-role="admin" data-id="admin">管理者で試す</button>
          <button type="button" class="btn demo-fill" data-role="staff" data-id="staff">スタッフで試す</button>
        </div>
        <p class="demo-text">ID <code>admin</code> または <code>staff</code>、パスワード <code>${DEMO_PASSWORD}</code></p>
        <button type="button" class="demo-reset" id="demoReset">デモのデータを初期状態に戻す</button>`;
      shell.appendChild(card);

      card.querySelectorAll('.demo-fill').forEach((btn) => {
        btn.addEventListener('click', () => {
          document.getElementById('loginRole').value = btn.dataset.role;
          document.getElementById('loginId').value = btn.dataset.id;
          document.getElementById('loginPassword').value = DEMO_PASSWORD;
          document.getElementById('loginForm').requestSubmit();
        });
      });
      card.querySelector('#demoReset').addEventListener('click', () => {
        if (!window.confirm('会計・メニュー・アカウントをすべて初期状態に戻します。よろしいですか？')) return;
        resetDemo();
        window.location.reload();
      });
    });
  }
})();

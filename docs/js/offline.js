import { ping, postOrder, NetworkError, ApiError } from './api.js';
import { storageGet, storageSet, randomId } from './device.js';
import { alertDialog } from './order-ui.js';

// 会計の送信キューと、オンライン／オフラインの判定。
// 会計はまずキュー（localStorage）に書いてから送る。送れなかったものは復帰後に古い順に再送する。
// サーバーは client_uuid で同じ会計を見分けるので、何度送っても二重にはならない。

const QUEUE_KEY = 'queue.v1';
const MENU_KEY = 'menu.v1';
const LOCAL_NO_KEY = 'queue.local_no';
const PING_INTERVAL_MS = 15000;

const listeners = new Set();
const syncedListeners = new Set();
const sending = new Set();

const state = {
  // 貸与版：この端末でログインしている人（未送信の会計に「誰の会計か」を付ける。送信時の記録はサーバーのセッションの人）
  ownerUserId: null,
  online: navigator.onLine,
  needsLogin: false,
  syncing: false,
};

function readQueue() {
  const queue = storageGet(QUEUE_KEY, []);
  return Array.isArray(queue) ? queue : [];
}

function writeQueue(queue) {
  if (!storageSet(QUEUE_KEY, queue)) {
    // 容量不足などで保存できないと、オフライン中の会計が消えるおそれがある
    alertDialog('端末に会計データを保存できませんでした。オンラインに戻るまで、紙にも控えてください。');
  }
  notify();
}

function notify() {
  const snapshot = getNetState();
  document.body.dataset.net = snapshot.online ? 'online' : 'offline';
  listeners.forEach((fn) => fn(snapshot));
}

function setOnline(online) {
  if (state.online === online) return;
  state.online = online;
  notify();
  if (online) flushQueue();
}

export function subscribeNet(fn) {
  listeners.add(fn);
  fn(getNetState());
  return () => listeners.delete(fn);
}

// キューの会計がサーバーに届いたとき fn(clientUuid, order) を呼ぶ
export function onOrderSynced(fn) {
  syncedListeners.add(fn);
  return () => syncedListeners.delete(fn);
}

export function getNetState() {
  const queue = readQueue();
  return {
    online: state.online,
    needsLogin: state.needsLogin,
    syncing: state.syncing,
    pending: queue.filter((e) => e.status === 'pending').length,
    errors: queue.filter((e) => e.status === 'error').length,
  };
}

export function setQueueOwner(userId) {
  state.ownerUserId = userId;
}

export function getQueue() {
  return readQueue();
}

export function findQueued(clientUuid) {
  return readQueue().find((e) => e.client_uuid === clientUuid) || null;
}

/**
 * 会計をキューに入れる。items は [{menu_item_id, name, unit_price, quantity}]
 */
export function enqueueOrder({ items, receivedAmount, mode }) {
  const localNo = (storageGet(LOCAL_NO_KEY, 0) || 0) + 1;
  storageSet(LOCAL_NO_KEY, localNo);
  const entry = {
    client_uuid: randomId(),
    local_no: localNo,
    items,
    received_amount: mode === 'pro' ? null : receivedAmount,
    mode,
    user_id: state.ownerUserId,
    client_created_at: new Date().toISOString(),
    offline: false,
    status: 'pending',
    error: null,
  };
  writeQueue([...readQueue(), entry]);
  return entry;
}

export function updateQueued(clientUuid, patch) {
  const queue = readQueue();
  const entry = queue.find((e) => e.client_uuid === clientUuid);
  if (!entry || sending.has(clientUuid)) return null;
  Object.assign(entry, patch, { status: 'pending', error: null });
  writeQueue(queue);
  return entry;
}

export function removeQueued(clientUuid) {
  if (sending.has(clientUuid)) return false;
  writeQueue(readQueue().filter((e) => e.client_uuid !== clientUuid));
  return true;
}

function toPayload(entry) {
  const payload = {
    client_uuid: entry.client_uuid,
    mode: entry.mode,
    offline: entry.offline,
    client_created_at: entry.client_created_at,
    items: entry.items.map(({ menu_item_id, quantity, unit_price }) => ({ menu_item_id, quantity, unit_price })),
  };
  if (entry.mode !== 'pro') payload.received_amount = entry.received_amount;
  return payload;
}

/**
 * キューの1件を送る。
 * - 成功：キューから消してサーバーの会計を返す
 * - 通信できない・サーバーの一時的なエラー：オフライン会計として残し、null を返す
 * - 入力の誤り（400 など）：そのまま ApiError を投げる（キューには残る。呼び出し側で消すか決める）
 */
export async function sendQueued(clientUuid) {
  const entry = findQueued(clientUuid);
  if (!entry || sending.has(clientUuid)) return null;
  sending.add(clientUuid);
  try {
    const order = await postOrder(toPayload(entry), { noRedirect: true });
    sending.delete(clientUuid);
    removeQueued(clientUuid);
    state.needsLogin = false;
    setOnline(true);
    syncedListeners.forEach((fn) => fn(clientUuid, order));
    return order;
  } catch (err) {
    sending.delete(clientUuid);
    const temporary = err instanceof NetworkError || (err instanceof ApiError && err.status >= 500);
    if (temporary || (err instanceof ApiError && err.status === 401)) {
      // 会計そのものは済んでいるので、オフライン会計として残す（会計時の単価・時刻で記録される）
      const queue = readQueue();
      const queued = queue.find((e) => e.client_uuid === clientUuid);
      if (queued) {
        queued.offline = true;
        writeQueue(queue);
      }
      if (err instanceof ApiError && err.status === 401) {
        state.needsLogin = true;
        notify();
      } else if (err instanceof NetworkError) {
        setOnline(false);
      }
      return null;
    }
    throw err;
  }
}

export async function flushQueue() {
  if (state.syncing) return;
  state.syncing = true;
  notify();
  try {
    for (const entry of readQueue()) {
      if (entry.status !== 'pending' || !entry.offline) continue;
      try {
        const order = await sendQueued(entry.client_uuid);
        if (order === null) break; // まだつながらない
      } catch (err) {
        // 入力の誤りで受け付けられなかった（メニューが削除された など）。消さずに「要確認」として残す
        const queue = readQueue();
        const failed = queue.find((e) => e.client_uuid === entry.client_uuid);
        if (failed) {
          failed.status = 'error';
          failed.error = err.message;
          writeQueue(queue);
        }
      }
    }
  } finally {
    state.syncing = false;
    notify();
  }
}

async function checkConnection() {
  if (!navigator.onLine) {
    setOnline(false);
    return;
  }
  try {
    await ping();
    state.needsLogin = false;
    setOnline(true);
    if (getNetState().pending > 0) flushQueue();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      state.needsLogin = true;
      setOnline(true);
      notify();
      return;
    }
    setOnline(!(err instanceof NetworkError));
  }
}

export function startNetMonitor() {
  // 前回の画面で送る途中だった会計（再読み込み・電池切れなど）は、オフライン会計として送り直す
  const queue = readQueue();
  if (queue.some((e) => !e.offline)) {
    queue.forEach((e) => {
      e.offline = true;
    });
    storageSet(QUEUE_KEY, queue);
  }

  window.addEventListener('online', checkConnection);
  window.addEventListener('offline', () => setOnline(false));
  setInterval(checkConnection, PING_INTERVAL_MS);
  // ブラウザが端末のデータを勝手に消さないよう、永続化を頼む（断られても動作は変わらない）
  navigator.storage?.persist?.().catch(() => {});
  notify();
  checkConnection();
}

export function reportNetworkFailure() {
  setOnline(false);
}

export function cacheMenu(items) {
  storageSet(MENU_KEY, items);
}

export function getCachedMenu() {
  const items = storageGet(MENU_KEY, null);
  return Array.isArray(items) ? items : null;
}

// 未送信の会計を JSON ファイルとして書き出す（端末が壊れたときの控え）
export function downloadQueueBackup() {
  const blob = new Blob([JSON.stringify(readQueue(), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `pos-unsent-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

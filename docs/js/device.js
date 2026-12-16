// 端末ごとの設定・データを localStorage に置くときの共通処理。
// 置くのは会計データと画面の設定だけ（パスワードやトークンは置かない）。

// もとの版（pos.）と同じブラウザで使っても混ざらないよう、別の接頭辞にする
export const STORAGE_PREFIX = 'rpos.';

export function storageGet(key, fallback = null) {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function storageSet(key, value) {
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function randomId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  const bytes = window.crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// この端末（ブラウザ）の ID。スタッフが「この端末の直前の会計」を修正できるかの判定に使う
export function getDeviceId() {
  let id = storageGet('device_id');
  if (typeof id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(id)) {
    id = randomId();
    storageSet('device_id', id);
  }
  return id;
}

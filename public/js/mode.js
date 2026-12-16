import { storageGet, storageSet } from './device.js';

// プロモード（上級者向けの高速会計：商品選択 → 合計表示＆完了 → 商品選択）。
// 端末ごとに覚えておき、body[data-mode] で画面の枠やバッジを切り替える。

const KEY = 'pro_mode';
const listeners = new Set();
let pro = storageGet(KEY, false) === true;

function apply() {
  document.body.dataset.mode = pro ? 'pro' : 'normal';
  listeners.forEach((fn) => fn(pro));
}

export function isPro() {
  return pro;
}

export function setPro(value) {
  pro = value === true;
  storageSet(KEY, pro);
  apply();
}

export function subscribeMode(fn) {
  listeners.add(fn);
  fn(pro);
  return () => listeners.delete(fn);
}

apply();

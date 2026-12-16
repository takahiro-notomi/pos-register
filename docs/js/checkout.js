import { updateOrder, cancelOrder, NetworkError } from './api.js';
import { escapeHtml } from './escape.js';
import { isPro, setPro, subscribeMode } from './mode.js';
import { enqueueOrder, updateQueued, removeQueued, sendQueued, findQueued, getNetState, onOrderSynced } from './offline.js';
import { renderOrderLines, confirmDialog, yen } from './order-ui.js';

// 注文入力タブ（会計の流れ）
//   通常:     menu ─▶ payment ─[確定=保存]─▶ change ─[完了]─▶ complete ─▶ menu
//   プロ:     menu ─▶ proTotal ─[完了=保存（預り金=合計）]─▶ complete ─▶ menu
// お釣り画面から戻っても、保存済みの会計（state.saved）と預り金は残る。
// もう一度確定すると、新しく作らずに同じ会計を書き換える（修正記録が残る）。

const ORDER_STEP_ORDER = {
  normal: ['menu', 'payment', 'change', 'complete'],
  pro: ['menu', 'proTotal', 'complete'],
};
const COMPLETE_SCREEN_DURATION_MS = 1500;
// 完了ボタンの押し間違い（2度押し）で、完了画面をすぐ閉じてしまわないための待ち時間
const COMPLETE_TAP_GUARD_MS = 300;
const MAX_QUANTITY = 99;
const MAX_RECEIVED_DIGITS = 7;
const CHANGE_CONFIRM_THRESHOLD = 10000;
const QUICK_CASH = [1000, 5000, 10000];

const state = {
  menuItems: [],
  cart: new Map(), // menuItemId -> { item, quantity }
  receivedStr: '',
  screen: 'menu',
  // 保存済みの会計。{ type: 'server', order } または { type: 'local', clientUuid, localNo }
  saved: null,
  busy: false,
  showToast: () => {},
  onSaved: () => {},
};

const el = {};

function $(id) {
  return document.getElementById(id);
}

/* ---------- 計算 ---------- */

function getCartTotal() {
  let total = 0;
  for (const { item, quantity } of state.cart.values()) total += item.price * quantity;
  return total;
}

function getReceivedAmount() {
  return state.receivedStr === '' ? 0 : parseInt(state.receivedStr, 10);
}

function cartLines() {
  return [...state.cart.values()].map(({ item, quantity }) => ({ name: item.name, price: item.price, quantity }));
}

/* ---------- 画面遷移 ---------- */

function setBusy(busy) {
  state.busy = busy;
  el.proToggle.disabled = busy;
  el.confirmBtn.disabled = busy || !canConfirm();
  el.proDoneBtn.disabled = busy || state.cart.size === 0;
  el.doneBtn.disabled = busy;
  document.getElementById('syncBar').hidden = !busy && !getNetState().syncing;
}

function showOrderScreen(screen) {
  state.screen = screen;
  const screens = {
    menu: el.screenMenu,
    payment: el.screenPayment,
    proTotal: el.screenProTotal,
    change: el.screenChange,
    complete: el.screenComplete,
  };
  for (const [name, node] of Object.entries(screens)) node.hidden = name !== screen;

  // お釣り画面は「確定したときのモード」の並びで表示する
  const flow = screen === 'change' || screen === 'payment' ? 'normal' : screen === 'proTotal' ? 'pro' : isPro() ? 'pro' : 'normal';
  const order = ORDER_STEP_ORDER[flow];
  el.stepIndicator.dataset.flow = flow;
  const screenIndex = order.indexOf(screen);
  el.orderSteps.forEach((stepEl) => {
    const stepIndex = order.indexOf(stepEl.dataset.step);
    stepEl.classList.toggle('active', stepIndex === screenIndex);
    stepEl.classList.toggle('done', stepIndex !== -1 && stepIndex < screenIndex);
  });

  renderSavedBanner();
  const activeEl = screens[screen];
  activeEl.classList.add('fade-in');
  requestAnimationFrame(() => requestAnimationFrame(() => activeEl.classList.remove('fade-in')));
}

function renderSavedBanner() {
  const show = state.saved !== null && ['menu', 'payment', 'proTotal'].includes(state.screen);
  el.savedBanner.hidden = !show;
  document.body.classList.toggle('is-editing-saved', show);
  if (!show) return;
  const label = state.saved.type === 'server' ? `会計 #${state.saved.order.id}` : `未送信の会計（未送信-${state.saved.localNo}）`;
  el.savedBannerText.textContent = `✎ ${label} を修正中（保存済み）。もう一度確定すると、この会計を書き換えます`;
  el.proceedBtn.textContent = '修正して会計へ →';
}

/* ---------- 画面1: メニュー選択 ---------- */

function renderCategoryNav(categories) {
  el.categoryNav.innerHTML = '';
  categories.forEach((category, index) => {
    const btn = document.createElement('button');
    btn.className = 'category-nav-item';
    btn.textContent = category;
    btn.addEventListener('click', () => {
      document.getElementById(`menu-section-${index}`).scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    el.categoryNav.appendChild(btn);
  });
}

function buildMenuItemCard(item) {
  const card = document.createElement('div');
  card.className = 'card menu-item-card' + (item.is_soldout ? ' soldout' : '');
  card.innerHTML = `
    <div class="item-name">${escapeHtml(item.name)}</div>
    <div class="item-price">${yen(item.price)}</div>
  `;
  if (!item.is_soldout) {
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    const activate = () => {
      card.classList.add('is-added');
      setTimeout(() => card.classList.remove('is-added'), 200);
      addToCart(item);
    };
    card.addEventListener('click', activate);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activate();
      }
    });
  } else {
    card.setAttribute('aria-disabled', 'true');
  }
  return card;
}

function renderMenuSections() {
  const categories = [...new Set(state.menuItems.map((i) => i.category))];
  renderCategoryNav(categories);

  el.menuArea.innerHTML = '';
  if (state.menuItems.length === 0) {
    el.menuArea.innerHTML = '<div class="history-empty">メニューを読み込めませんでした。通信を確認して再読み込みしてください</div>';
  }
  categories.forEach((category, index) => {
    const section = document.createElement('section');
    section.className = 'menu-section';
    section.id = `menu-section-${index}`;

    const heading = document.createElement('h3');
    heading.className = 'menu-section-title';
    heading.textContent = category;
    section.appendChild(heading);

    const grid = document.createElement('div');
    grid.className = 'menu-grid';
    state.menuItems
      .filter((item) => item.category === category)
      .forEach((item) => grid.appendChild(buildMenuItemCard(item)));
    section.appendChild(grid);

    el.menuArea.appendChild(section);
  });
}

function addToCart(item) {
  const existing = state.cart.get(item.id);
  if (existing) {
    if (existing.quantity >= MAX_QUANTITY) return;
    existing.quantity += 1;
  } else {
    state.cart.set(item.id, { item, quantity: 1 });
  }
  renderCart();
}

function changeQuantity(itemId, delta) {
  const entry = state.cart.get(itemId);
  if (!entry) return;
  entry.quantity = Math.min(entry.quantity + delta, MAX_QUANTITY);
  if (entry.quantity <= 0) state.cart.delete(itemId);
  renderCart();
}

function renderCart() {
  el.cartItems.innerHTML = '';
  if (state.cart.size === 0) {
    el.cartItems.innerHTML = '<div class="cart-empty">カートは空です</div>';
  } else {
    for (const [itemId, { item, quantity }] of state.cart) {
      const row = document.createElement('div');
      row.className = 'cart-row';
      row.innerHTML = `
        <div class="cart-item-name">${escapeHtml(item.name)}</div>
        <button class="btn qty-btn" data-action="dec" aria-label="1つ減らす">−</button>
        <div class="qty-value">${quantity}</div>
        <button class="btn qty-btn" data-action="inc" aria-label="1つ増やす">＋</button>
        <div class="cart-item-subtotal">${yen(item.price * quantity)}</div>
      `;
      row.querySelector('[data-action="dec"]').addEventListener('click', () => changeQuantity(itemId, -1));
      row.querySelector('[data-action="inc"]').addEventListener('click', () => changeQuantity(itemId, 1));
      el.cartItems.appendChild(row);
    }
  }
  el.cartTotal.textContent = yen(getCartTotal());
  el.proceedBtn.disabled = state.cart.size === 0;
  if (state.saved === null) el.proceedBtn.textContent = '会計へ進む →';
}

function proceedToCheckout() {
  if (state.cart.size === 0) return;
  if (isPro()) enterProTotal();
  else enterPayment();
}

/* ---------- 画面2: 預り金入力 ---------- */

function canConfirm() {
  return state.cart.size > 0 && getReceivedAmount() >= getCartTotal();
}

function enterPayment() {
  el.dueTotal.textContent = yen(getCartTotal());
  renderOrderLines(el.paymentLines, cartLines());
  renderQuickCash();
  renderKeypadDisplay();
  showOrderScreen('payment');
}

function renderKeypadDisplay() {
  el.receivedDisplay.textContent = yen(getReceivedAmount());
  el.confirmBtn.disabled = state.busy || !canConfirm();
}

function renderKeypad() {
  const keys = ['7', '8', '9', '4', '5', '6', '1', '2', '3', 'C', '0', '⌫'];
  el.keypad.innerHTML = '';
  for (const key of keys) {
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.textContent = key;
    btn.addEventListener('click', () => {
      btn.classList.add('is-pressed');
      setTimeout(() => btn.classList.remove('is-pressed'), 150);
      handleKeypadPress(key);
    });
    el.keypad.appendChild(btn);
  }
}

// よく使う金額（ちょうど・千円・五千円・一万円）をワンタップで入れる。
// 押す位置を覚えられるよう4つは常に同じ並びで出し、合計に足りない金額はグレーにして押せなくする
function renderQuickCash() {
  const total = getCartTotal();
  el.quickCash.innerHTML = '';
  const amounts = [total, ...QUICK_CASH];
  amounts.forEach((amount, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn quick-cash-btn';
    btn.textContent = i === 0 ? 'ちょうど' : yen(amount);
    btn.disabled = amount < total;
    btn.addEventListener('click', () => {
      state.receivedStr = String(amount);
      renderKeypadDisplay();
    });
    el.quickCash.appendChild(btn);
  });
}

function handleKeypadPress(key) {
  if (key === 'C') {
    state.receivedStr = '';
  } else if (key === '⌫') {
    state.receivedStr = state.receivedStr.slice(0, -1);
  } else {
    if (state.receivedStr.length >= MAX_RECEIVED_DIGITS) return;
    if (state.receivedStr === '' && key === '0') return;
    state.receivedStr += key;
  }
  renderKeypadDisplay();
}

function showError(target, message) {
  target.textContent = message;
  target.hidden = false;
  setTimeout(() => {
    target.hidden = true;
  }, 4000);
}

/**
 * 会計を保存する。保存済みなら同じ会計を書き換える。
 * 戻り値: { changeAmount, offline }
 */
async function saveCheckout({ pro }) {
  const total = getCartTotal();
  const receivedAmount = pro ? total : getReceivedAmount();
  const mode = pro ? 'pro' : 'normal';
  const items = [...state.cart.values()].map(({ item, quantity }) => ({
    menu_item_id: item.id,
    name: item.name,
    unit_price: item.price,
    quantity,
  }));

  if (state.saved?.type === 'server') {
    try {
      const order = await updateOrder(state.saved.order.id, {
        items: items.map(({ menu_item_id, quantity }) => ({ menu_item_id, quantity })),
        received_amount: receivedAmount,
        revision: state.saved.order.revision,
        reason: 'in_checkout',
      });
      state.saved = { type: 'server', order };
      state.onSaved(order);
      return { changeAmount: order.change_amount, offline: false };
    } catch (err) {
      if (err instanceof NetworkError) {
        throw new Error('オフラインのため、送信済みの会計は書き換えられません。「修正をやめる」で閉じ、つながってから会計履歴で修正してください');
      }
      throw err;
    }
  }

  let clientUuid;
  if (state.saved?.type === 'local') {
    if (!findQueued(state.saved.clientUuid)) {
      // ここに来るのは送信と同時に押したときだけ。二重に作らないよう止める
      throw new Error('この会計は送信済みになりました。もう一度確定してください');
    }
    clientUuid = state.saved.clientUuid;
    updateQueued(clientUuid, { items, received_amount: pro ? null : receivedAmount, mode });
  } else {
    const entry = enqueueOrder({ items, receivedAmount, mode });
    clientUuid = entry.client_uuid;
    state.saved = { type: 'local', clientUuid, localNo: entry.local_no };
  }

  try {
    const order = await sendQueued(clientUuid);
    if (order) {
      state.saved = { type: 'server', order };
      state.onSaved(order);
      return { changeAmount: order.change_amount, offline: false };
    }
    // 送れなかった：端末に残して会計は続ける（つながったら自動で送る）
    state.onSaved(null);
    return { changeAmount: receivedAmount - total, offline: true };
  } catch (err) {
    // 品切れなどで受け付けられなかった。まだ会計は済んでいないので、キューから消してやり直してもらう
    if (!findQueued(clientUuid)?.offline) {
      removeQueued(clientUuid);
      if (state.saved?.type === 'local' && state.saved.clientUuid === clientUuid) state.saved = null;
    }
    throw err;
  }
}

async function handleConfirm() {
  if (state.busy || !canConfirm()) return;

  const change = getReceivedAmount() - getCartTotal();
  if (change >= CHANGE_CONFIRM_THRESHOLD) {
    if (!(await confirmDialog(`お釣りが${yen(change)}になりますが、よろしいですか？`, { okLabel: '確定する' }))) return;
  }

  setBusy(true);
  try {
    const result = await saveCheckout({ pro: false });
    enterChange(result);
  } catch (err) {
    showError(el.errorMessage, err.message);
  } finally {
    setBusy(false);
    renderKeypadDisplay();
  }
}

/* ---------- 画面2'（プロモード）: 合計表示＆完了 ---------- */

function enterProTotal() {
  el.proTotalDisplay.textContent = yen(getCartTotal());
  renderOrderLines(el.proLines, cartLines());
  el.proDoneBtn.disabled = state.busy || state.cart.size === 0;
  showOrderScreen('proTotal');
}

async function handleProDone() {
  if (state.busy || state.cart.size === 0) return;
  setBusy(true);
  try {
    const result = await saveCheckout({ pro: true });
    if (result.offline) state.showToast('オフラインのため端末に保存しました', 'info');
    finishCheckout();
  } catch (err) {
    showError(el.proErrorMessage, err.message);
  } finally {
    setBusy(false);
  }
}

/* ---------- 画面3: お釣り表示 ---------- */

function enterChange({ changeAmount, offline }) {
  el.changeAmountDisplay.textContent = yen(changeAmount);
  el.changeDetail.textContent = `合計 ${yen(getCartTotal())} ／ 預り金 ${yen(getReceivedAmount())}`;
  el.changeOfflineNote.hidden = !offline;
  renderOrderLines(el.changeLines, cartLines());
  renderModeNote();
  showOrderScreen('change');
}

function renderModeNote() {
  // お釣り画面でプロモードに切り替えたときは、この会計はそのまま。次の会計から反映する
  el.changeModeNote.hidden = !isPro();
  el.changeModeNote.textContent = '⚡ プロモードは次の会計から使われます';
}

function backFromChange(target) {
  if (state.busy) return;
  if (target === 'payment') {
    if (isPro()) enterProTotal();
    else enterPayment();
  } else {
    showOrderScreen('menu');
  }
}

function resetCheckout() {
  state.cart.clear();
  state.receivedStr = '';
  state.saved = null;
  renderCart();
}

let completeShownAt = 0;

function finishCheckout() {
  resetCheckout();
  showOrderScreen('complete');
  completeShownAt = Date.now();
  setTimeout(leaveCompleteScreen, COMPLETE_SCREEN_DURATION_MS);
}

function leaveCompleteScreen() {
  if (state.screen === 'complete') showOrderScreen('menu');
}

// 完了画面は待たずにタップでも戻れる
function handleCompleteTap() {
  if (Date.now() - completeShownAt < COMPLETE_TAP_GUARD_MS) return;
  leaveCompleteScreen();
}

/* ---------- 保存済み会計の修正をやめる・取り消す ---------- */

async function stopEditingSaved() {
  if (!(await confirmDialog('保存済みの内容のまま、この会計の修正を終わります。よろしいですか？', { okLabel: '修正をやめる' }))) return;
  resetCheckout();
  showOrderScreen('menu');
}

async function cancelSaved() {
  if (!state.saved || state.busy) return;
  const label = state.saved.type === 'server' ? `会計 #${state.saved.order.id}` : `未送信-${state.saved.localNo}`;
  if (!(await confirmDialog(`${label} を取り消しますか？（売上から外れます）`, { okLabel: '取り消す', danger: true }))) return;
  if (!state.saved || state.busy) return;
  setBusy(true);
  try {
    if (state.saved.type === 'server') {
      await cancelOrder(state.saved.order.id, state.saved.order.revision);
    } else if (!removeQueued(state.saved.clientUuid)) {
      throw new Error('送信中のため取り消せませんでした。少し待ってからやり直してください');
    }
    state.showToast(`${label} を取り消しました`, 'info');
    resetCheckout();
    showOrderScreen('menu');
    state.onSaved(null);
  } catch (err) {
    state.showToast(err instanceof NetworkError ? 'オフラインのため取り消せませんでした' : err.message);
  } finally {
    setBusy(false);
  }
}

/* ---------- プロモードの切り替え ---------- */

function handleModeChange(pro) {
  el.proToggle.setAttribute('aria-pressed', String(pro));
  el.proToggle.querySelector('.pro-toggle-state').textContent = pro ? 'ON' : 'OFF';
  // 会計の途中で切り替えたら、今の画面に合わせて移る（カート・預り金・保存済みの会計はそのまま）
  if (state.screen === 'payment' && pro) enterProTotal();
  else if (state.screen === 'proTotal' && !pro) enterPayment();
  else if (state.screen === 'change') renderModeNote();
  else showOrderScreen(state.screen);
}

/* ---------- 外から使う ---------- */

export function isCheckoutBusy() {
  return state.busy;
}

export function hasCheckoutInProgress() {
  return state.cart.size > 0 || state.saved !== null;
}

// 履歴から会計を直したときに、修正中の会計と食い違わないようにする
export function notifyOrderChanged(order) {
  if (state.saved?.type === 'server' && state.saved.order.id === order.id) {
    if (order.status === 'cancelled') {
      resetCheckout();
      showOrderScreen('menu');
    } else {
      state.saved = { type: 'server', order };
    }
  }
}

export function goToOrderMenu() {
  if (state.screen === 'complete') showOrderScreen('menu');
}

export function setMenuItems(items) {
  state.menuItems = items;
  renderMenuSections();
}

export function initCheckout({ menuItems, showToast, onSaved }) {
  Object.assign(el, {
    screenMenu: $('screenMenu'),
    screenPayment: $('screenPayment'),
    screenProTotal: $('screenProTotal'),
    screenChange: $('screenChange'),
    screenComplete: $('screenComplete'),
    stepIndicator: $('orderStepIndicator'),
    orderSteps: document.querySelectorAll('.order-step'),
    savedBanner: $('savedBanner'),
    savedBannerText: $('savedBannerText'),
    categoryNav: $('categoryNav'),
    menuArea: $('menuArea'),
    cartItems: $('cartItems'),
    cartTotal: $('cartTotal'),
    proceedBtn: $('proceedBtn'),
    backToMenuBtn: $('backToMenuBtn'),
    dueTotal: $('dueTotal'),
    receivedDisplay: $('receivedDisplay'),
    quickCash: $('quickCash'),
    keypad: $('keypad'),
    paymentLines: $('paymentLines'),
    confirmBtn: $('confirmBtn'),
    errorMessage: $('errorMessage'),
    proBackBtn: $('proBackBtn'),
    proTotalDisplay: $('proTotalDisplay'),
    proLines: $('proLines'),
    proDoneBtn: $('proDoneBtn'),
    proErrorMessage: $('proErrorMessage'),
    changeAmountDisplay: $('changeAmountDisplay'),
    changeDetail: $('changeDetail'),
    changeOfflineNote: $('changeOfflineNote'),
    changeModeNote: $('changeModeNote'),
    changeLines: $('changeLines'),
    doneBtn: $('doneBtn'),
    proToggle: $('proToggle'),
  });
  state.showToast = showToast;
  state.onSaved = onSaved;
  state.menuItems = menuItems;

  renderMenuSections();
  renderCart();
  renderKeypad();
  showOrderScreen('menu');

  el.proceedBtn.addEventListener('click', proceedToCheckout);
  el.backToMenuBtn.addEventListener('click', () => showOrderScreen('menu'));
  el.confirmBtn.addEventListener('click', handleConfirm);
  el.proBackBtn.addEventListener('click', () => showOrderScreen('menu'));
  el.proDoneBtn.addEventListener('click', handleProDone);
  el.doneBtn.addEventListener('click', finishCheckout);
  el.screenComplete.addEventListener('click', handleCompleteTap);
  $('changeBackToMenuBtn').addEventListener('click', () => backFromChange('menu'));
  $('changeBackToPaymentBtn').addEventListener('click', () => backFromChange('payment'));
  $('stopEditingBtn').addEventListener('click', stopEditingSaved);
  $('cancelSavedBtn').addEventListener('click', cancelSaved);
  el.proToggle.addEventListener('click', () => {
    if (!state.busy) setPro(!isPro());
  });

  subscribeMode(handleModeChange);

  // 端末に保存していた修正中の会計が、裏で送信されたら以後はサーバーの会計として扱う
  onOrderSynced((clientUuid, order) => {
    if (state.saved?.type === 'local' && state.saved.clientUuid === clientUuid) {
      state.saved = { type: 'server', order };
      renderSavedBanner();
    }
  });
}

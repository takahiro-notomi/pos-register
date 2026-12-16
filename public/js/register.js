import { getMenu, getOrders, getIssues, updateOrder, cancelOrder, setBookmark, getSession, logout, changeOwnPassword, NetworkError } from './api.js';
import { createToast } from './toast.js';
import { escapeHtml } from './escape.js';
import { storageGet, storageSet } from './device.js';
import { isPro, setPro, subscribeMode } from './mode.js';
import {
  startNetMonitor,
  subscribeNet,
  getNetState,
  getQueue,
  updateQueued,
  removeQueued,
  cacheMenu,
  getCachedMenu,
  downloadQueueBackup,
  flushQueue,
  onOrderSynced,
  setQueueOwner,
} from './offline.js';
import { initCheckout, notifyOrderChanged, hasCheckoutInProgress, setMenuItems } from './checkout.js';
import { yen, formatTime, summarizeItems, openDialog, confirmDialog, openIssueComposer, openOrderThread } from './order-ui.js';
import { openOrderEditor } from './order-editor.js';

const state = {
  activeTab: 'order',
  role: storageGet('last_role', 'staff'),
  user: storageGet('last_user', null), // { id, login_id, display_name }
  menuItems: [],
  historyOrders: [], // サーバーの会計（取得できたもの）
  historyLoaded: false,
  openIssueCount: 0, // 未解決の報告（管理者に表示）
};

const el = {
  sidebarTabs: document.querySelectorAll('.sidebar-tab'),
  tabOrder: document.getElementById('tabOrder'),
  tabHistory: document.getElementById('tabHistory'),
  tabSummary: document.getElementById('tabSummary'),
  netBadge: document.getElementById('netBadge'),
  proBadge: document.getElementById('proBadge'),
  syncBar: document.getElementById('syncBar'),
  historyList: document.getElementById('historyList'),
  historyHint: document.getElementById('historyHint'),
  historyFilter: document.getElementById('historyFilter'),
  historyIssueCount: document.getElementById('historyIssueCount'),
  summaryCards: document.getElementById('summaryCards'),
  summaryItemList: document.getElementById('summaryItemList'),
};

const showToast = createToast();
const isAdmin = () => state.role === 'admin';

/* ---------- サイドバータブ切り替え ---------- */

function showTab(tab, { hint = '' } = {}) {
  state.activeTab = tab;
  el.tabOrder.hidden = tab !== 'order';
  el.tabHistory.hidden = tab !== 'history';
  el.tabSummary.hidden = tab !== 'summary';

  el.sidebarTabs.forEach((tabEl) => {
    tabEl.classList.toggle('active', tabEl.dataset.tab === tab);
  });

  el.historyHint.hidden = hint === '';
  el.historyHint.textContent = hint;

  if (tab === 'history') loadHistory();
  if (tab === 'summary') loadSummary();
}

/* ---------- 状態の表示（左上のバッジ・画面の枠） ---------- */

function renderNetBadge(net) {
  let text = '● オンライン';
  let level = 'ok';
  if (!net.online) {
    text = '⚠ オフライン';
    level = 'offline';
  } else if (net.needsLogin) {
    text = '⚠ 要ログイン';
    level = 'offline';
  }
  if (net.pending > 0) text += ` ・ 未送信 ${net.pending}件`;
  if (net.errors > 0) text += ` ・ 要確認 ${net.errors}件`;
  el.netBadge.textContent = text;
  el.netBadge.dataset.level = level;
  el.syncBar.hidden = !net.syncing;
}

function renderProBadge(pro) {
  el.proBadge.hidden = !pro;
}

/* ---------- 会計履歴 ---------- */

// 「直前の会計」= 自分が最後に作った会計（自分の未送信があればそれ）。スタッフが修正・取消できるのはこれだけ
function findLatest(orders, queue) {
  const myId = state.user?.id ?? null;
  const myQueue = queue.filter((e) => e.user_id === myId);
  if (myQueue.length > 0) return { type: 'local', entry: myQueue[myQueue.length - 1] };
  const mine = orders.filter((o) => o.created_user_id === myId);
  if (mine.length === 0) return null;
  return { type: 'server', order: mine.reduce((a, b) => (b.id > a.id ? b : a)) };
}

function localEntryToOrder(entry) {
  const items = entry.items.map((i) => ({ menu_item_id: i.menu_item_id, name: i.name, price: i.unit_price, quantity: i.quantity }));
  const total = items.reduce((sum, i) => sum + i.price * i.quantity, 0);
  const received = entry.mode === 'pro' ? total : entry.received_amount;
  return { items, total, received_amount: received, change_amount: received - total, mode: entry.mode };
}

function actionButton(label, className, onClick, disabled = false) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `btn history-action-btn ${className}`;
  btn.textContent = label;
  btn.disabled = disabled;
  btn.addEventListener('click', onClick);
  return btn;
}

function buildLocalRow(entry, isLatest) {
  const order = localEntryToOrder(entry);
  const row = document.createElement('div');
  row.className = 'card history-row history-row-local';
  row.innerHTML = `
    <div class="history-id">未送信-${entry.local_no}</div>
    <div class="history-items">${summarizeItems(order.items)}<div class="history-meta">${formatTime(entry.client_created_at)}${entry.mode === 'pro' ? ' ・ ⚡プロ' : ''}</div></div>
    <div class="history-total">${yen(order.total)}</div>
    <span class="badge ${entry.status === 'error' ? 'badge-cancelled' : 'badge-pending'}">${entry.status === 'error' ? '要確認' : '未送信'}</span>
    <div class="history-actions"></div>
  `;
  if (entry.status === 'error') {
    const err = document.createElement('div');
    err.className = 'history-error';
    err.textContent = `送信できませんでした：${entry.error}（管理者に伝え、「未送信データを書き出す」で控えを残してください）`;
    row.querySelector('.history-items').appendChild(err);
  }
  const actions = row.querySelector('.history-actions');
  if (isLatest) {
    actions.appendChild(actionButton('取消', 'btn-danger', async () => {
      if (!(await confirmDialog(`未送信-${entry.local_no} を取り消しますか？（送信せずに消します）`, { okLabel: '取り消す', danger: true }))) return;
      if (!removeQueued(entry.client_uuid)) showToast('送信中のため取り消せませんでした');
      renderHistory();
    }));
    actions.appendChild(actionButton('編集', '', () => {
      openOrderEditor({
        title: `未送信-${entry.local_no} を編集`,
        order,
        menuItems: state.menuItems,
        showToast,
        note: 'この会計はまだ送信されていません。保存すると、送信する内容が書き換わります。',
        onSave: async (payload) => {
          const byId = new Map(state.menuItems.map((m) => [m.id, m]));
          const original = new Map(order.items.map((i) => [i.menu_item_id, i]));
          const items = payload.items.map(({ menu_item_id, quantity }) => ({
            menu_item_id,
            quantity,
            name: original.get(menu_item_id)?.name ?? byId.get(menu_item_id)?.name ?? '',
            unit_price: original.get(menu_item_id)?.price ?? byId.get(menu_item_id)?.price ?? 0,
          }));
          if (!updateQueued(entry.client_uuid, { items, received_amount: entry.mode === 'pro' ? null : payload.received_amount })) {
            throw new Error('送信中のため保存できませんでした。少し待ってから開き直してください');
          }
          renderHistory();
        },
      });
    }));
  }
  return row;
}

function buildServerRow(order, isLatest) {
  const row = document.createElement('div');
  row.className = 'card history-row' + (order.status === 'cancelled' ? ' is-cancelled' : '') + (isLatest ? ' is-latest' : '');
  const issueBadge =
    order.issues.total > 0
      ? `<span class="badge ${order.issues.open > 0 ? 'badge-open' : 'badge-closed'}">報告 ${order.issues.open}/${order.issues.total}</span>`
      : '';
  const meta = [
    formatTime(order.created_at),
    order.mode === 'pro' ? '⚡プロ' : '',
    order.offline ? 'オフライン会計' : '',
    order.revision > 1 ? `修正 ${order.revision - 1}回` : '',
    order.created_by ? `会計: ${order.created_by}` : '',
    isLatest ? 'あなたの直前の会計' : '',
  ].filter(Boolean).join(' ・ ');
  row.innerHTML = `
    <button type="button" class="bookmark-btn ${order.bookmarked ? 'is-on' : ''}" aria-label="ブックマーク" aria-pressed="${order.bookmarked}">${order.bookmarked ? '★' : '☆'}</button>
    <div class="history-id">#${order.id}</div>
    <div class="history-items">${summarizeItems(order.items)}<div class="history-meta">${escapeHtml(meta)}</div></div>
    <div class="history-total">${yen(order.total)}</div>
    <span class="badge ${order.status === 'completed' ? 'badge-done' : 'badge-cancelled'}">${order.status === 'completed' ? '会計済み' : '取消済み'}</span>
    ${issueBadge}
    <div class="history-actions"></div>
  `;

  const online = getNetState().online;
  row.querySelector('.bookmark-btn').addEventListener('click', async () => {
    try {
      await setBookmark(order.id, !order.bookmarked);
      await loadHistory();
    } catch (err) {
      showToast(err.message);
    }
  });

  const actions = row.querySelector('.history-actions');
  const canModify = order.status === 'completed' && (isAdmin() || isLatest);
  if (canModify) {
    actions.appendChild(actionButton('取消', 'btn-danger', () => handleCancel(order, isLatest), !online));
    actions.appendChild(actionButton('編集', '', () => handleEdit(order, isLatest), !online));
  }
  // 管理者は自分で直せるので［問題報告］は出さない（あとで直すものは［メモ］か ★ で残す）
  if (!canModify && !isAdmin()) {
    actions.appendChild(actionButton('問題報告', 'btn-report', () => composeIssue(order, 'report'), !online));
  }
  actions.appendChild(actionButton('メモ', '', () => composeIssue(order, 'memo'), !online));
  actions.appendChild(actionButton('記録', '', () => showThread(order), !online));
  return row;
}

function isMine(o) {
  return o.created_user_id === (state.user?.id ?? null);
}

function isLatestOrder(order) {
  const latest = findLatest(state.historyOrders, getQueue());
  return latest?.type === 'server' && latest.order.id === order.id;
}

// 未解決の報告の件数を、管理者のサイドバーに出す
function updateOpenIssueCount(count) {
  state.openIssueCount = count;
  const show = isAdmin() && count > 0;
  el.historyIssueCount.hidden = !show;
  el.historyIssueCount.textContent = String(count);
}

async function refreshOpenIssueCount() {
  if (!isAdmin()) return;
  try {
    updateOpenIssueCount((await getIssues({ status: 'open' })).length);
  } catch {
    // オフラインなどで取れないときは前の件数のまま
  }
}

function renderHistory() {
  const queue = getQueue();
  const latest = findLatest(state.historyOrders, queue);
  const filter = el.historyFilter.value;
  el.historyList.innerHTML = '';

  if (filter === 'all' || filter === 'mine') {
    [...queue].reverse().forEach((entry) => {
      const isLatest = latest?.type === 'local' && latest.entry.client_uuid === entry.client_uuid;
      el.historyList.appendChild(buildLocalRow(entry, isLatest));
    });
  }

  if (!state.historyLoaded) {
    const note = document.createElement('div');
    note.className = 'history-empty';
    note.textContent = 'オフラインのため、送信済みの会計は表示できません';
    el.historyList.appendChild(note);
    return;
  }

  const filters = {
    all: () => true,
    mine: (o) => isMine(o),
    issues: (o) => o.issues.open > 0,
    bookmarked: (o) => o.bookmarked,
  };
  const emptyMessages = {
    all: '会計はまだありません',
    mine: '自分の会計はまだありません',
    issues: '未解決の報告はありません',
    bookmarked: '★ を付けた会計はありません',
  };
  const orders = state.historyOrders.filter(filters[filter] || filters.all).sort((a, b) => b.id - a.id);
  if (orders.length === 0 && el.historyList.children.length === 0) {
    el.historyList.innerHTML = `<div class="history-empty">${emptyMessages[filter] || emptyMessages.all}</div>`;
    return;
  }
  for (const order of orders) {
    const isLatest = latest?.type === 'server' && latest.order.id === order.id;
    el.historyList.appendChild(buildServerRow(order, isLatest));
  }
}

async function loadHistory() {
  try {
    state.historyOrders = await getOrders();
    state.historyLoaded = true;
    updateOpenIssueCount(state.historyOrders.filter((o) => o.issues.open > 0).length);
  } catch (err) {
    state.historyLoaded = false;
    if (!(err instanceof NetworkError)) showToast(err.message);
  }
  if (state.activeTab === 'history') renderHistory();
}

function afterOrderChanged(order) {
  notifyOrderChanged(order);
  loadHistory();
}

// 管理者が「直前の会計」以外を直すときは、押し間違いでないか会計の中身を見せて確かめる
function describeOrderForConfirm(order) {
  return `#${order.id}（${formatTime(order.created_at)}・${order.items.map((i) => `${i.name}×${i.quantity}`).join(', ')}・${yen(order.total)}）`;
}

async function handleCancel(order, isLatest = false) {
  const warning = isLatest ? '' : `\n\n⚠ これは${'自分の'}直前の会計ではありません。`;
  if (!(await confirmDialog(`会計 ${describeOrderForConfirm(order)} を取り消しますか？（売上から外れます）${warning}`, { okLabel: '取り消す', danger: true }))) return;
  try {
    afterOrderChanged(await cancelOrder(order.id, order.revision));
    showToast(`会計 #${order.id} を取り消しました`, 'info');
  } catch (err) {
    showToast(err.message);
  }
}

async function handleEdit(order, isLatest = false) {
  if (!isLatest && !(await confirmDialog(`会計 ${describeOrderForConfirm(order)} を編集します。\n⚠ これは自分の直前の会計ではありません。よろしいですか？`, { okLabel: '編集する' }))) {
    return;
  }
  openOrderEditor({
    title: `会計 #${order.id} を編集`,
    order,
    menuItems: state.menuItems,
    showToast,
    note: isAdmin() ? '' : 'スタッフが修正できるのは、自分の直前の会計だけです。修正は記録に残ります。',
    onSave: async (payload) => {
      afterOrderChanged(await updateOrder(order.id, { ...payload, revision: order.revision, reason: 'edit' }));
    },
  });
}

function composeIssue(order, kind) {
  openIssueComposer({
    order,
    kind,
    showToast,
    onDone: () => {
      showToast(kind === 'report' ? '問題報告を保存しました。管理者が確認します' : 'メモを保存しました', 'info');
      loadHistory();
    },
  });
}

function showThread(order) {
  const actions = [];
  if (order.status === 'completed' && isAdmin()) {
    actions.push({ label: '編集', onClick: () => handleEdit(order, isLatestOrder(order)) });
  }
  openOrderThread({ order, isAdmin: isAdmin(), showToast, actions, onChanged: loadHistory });
}

/* ---------- 売上集計タブ ---------- */

function renderSummaryCard(label, value) {
  const card = document.createElement('div');
  card.className = 'card summary-card';
  card.innerHTML = `
    <div class="summary-card-label">${label}</div>
    <div class="summary-card-value">${value}</div>
  `;
  return card;
}

function isToday(createdAtIso) {
  const orderDate = new Date(createdAtIso);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  return orderDate >= startOfToday;
}

async function loadSummary() {
  let orders = [];
  let offline = false;
  try {
    orders = await getOrders();
  } catch (err) {
    offline = true;
    if (!(err instanceof NetworkError)) showToast(err.message);
  }
  // 未送信の会計も今日の売上に含める（送信されると重複しないようキューから消える）
  const pending = getQueue()
    .filter((e) => isToday(e.client_created_at))
    .map((e) => ({ ...localEntryToOrder(e), status: 'completed', created_at: e.client_created_at }));
  const activeOrders = [...orders, ...pending].filter((o) => o.status !== 'cancelled' && isToday(o.created_at));

  const totalRevenue = activeOrders.reduce((sum, o) => sum + o.total, 0);
  const itemQuantities = new Map();
  for (const order of activeOrders) {
    for (const item of order.items) {
      itemQuantities.set(item.name, (itemQuantities.get(item.name) || 0) + item.quantity);
    }
  }

  el.summaryCards.innerHTML = '';
  el.summaryCards.appendChild(renderSummaryCard('本日の合計売上', yen(totalRevenue)));
  el.summaryCards.appendChild(renderSummaryCard('会計件数', `${activeOrders.length}件`));
  if (pending.length > 0 || offline) {
    el.summaryCards.appendChild(
      renderSummaryCard(offline ? 'オフライン（端末の分のみ）' : 'うち未送信', `${pending.length}件`)
    );
  }

  const sortedItems = [...itemQuantities.entries()].sort((a, b) => b[1] - a[1]);
  el.summaryItemList.innerHTML = '';
  if (sortedItems.length === 0) {
    el.summaryItemList.innerHTML = '<div class="history-empty">販売実績はまだありません</div>';
    return;
  }
  for (const [name, qty] of sortedItems) {
    const row = document.createElement('div');
    row.className = 'card summary-item-row';
    row.innerHTML = `<span>${escapeHtml(name)}</span><span class="summary-item-qty">${qty}</span>`;
    el.summaryItemList.appendChild(row);
  }
}

/* ---------- ヘルプ（コマンド選択） ---------- */

async function editLatestDirectly() {
  await loadHistory();
  const latest = findLatest(state.historyOrders, getQueue());
  if (!latest) {
    showToast('あなたの会計はまだありません');
    return;
  }
  if (latest.type === 'local') {
    showTab('history', { hint: '未送信の会計は、一番上の行の［編集］から直せます。' });
    return;
  }
  if (latest.order.status !== 'completed') {
    showToast(`直前の会計 #${latest.order.id} は取消済みです`);
    return;
  }
  handleEdit(latest.order, true);
}

// 貸与版：自分のパスワードを変える（管理者から渡された初期パスワードのままにしない）
function openPasswordDialog() {
  const { body, footer, close } = openDialog({ title: '自分のパスワードを変更' });
  body.innerHTML = `
    <label class="field-label">現在のパスワード<input type="password" class="issue-textarea" data-field="current" autocomplete="current-password" /></label>
    <label class="field-label">新しいパスワード（10文字以上、ID を含めない）<input type="password" class="issue-textarea" data-field="next" minlength="10" maxlength="72" autocomplete="new-password" /></label>
    <label class="field-label">新しいパスワード（確認）<input type="password" class="issue-textarea" data-field="confirm" minlength="10" maxlength="72" autocomplete="new-password" /></label>
  `;
  footer.innerHTML = '<button type="button" class="btn btn-accent">変更する</button>';
  const value = (name) => body.querySelector(`[data-field="${name}"]`).value;
  footer.querySelector('button').addEventListener('click', async () => {
    if (value('next') !== value('confirm')) {
      showToast('新しいパスワードが確認用と一致しません');
      return;
    }
    try {
      await changeOwnPassword({ current_password: value('current'), new_password: value('next') });
      close(true);
      showToast('パスワードを変更しました', 'info');
    } catch (err) {
      showToast(err.message);
    }
  });
}

function showHistory(filter, hint = '') {
  el.historyFilter.value = filter;
  showTab('history', { hint });
}

async function openAdminScreen() {
  if (hasCheckoutInProgress() && !(await confirmDialog('会計の途中です。管理画面を開くと、入力中のカート・預り金は消えます（保存済みの会計はそのまま）。開きますか？', { okLabel: '管理画面を開く' }))) {
    return;
  }
  window.location.href = '/admin';
}

function openHelp() {
  const admin = isAdmin();
  const { body, close } = openDialog({ title: 'ヘルプ ・ やりたいことを選ぶ' });

  const sections = [
    {
      title: '会計を直す',
      commands: [
        {
          label: '✎ 直前の会計を直す',
          desc: 'あ、間違えた！ たった今の会計の商品・個数・預り金を編集する',
          run: editLatestDirectly,
        },
        admin
          ? {
              label: '📋 前の会計を直す',
              desc: '会計履歴から選んで［編集］［取消］（直前の会計以外は確認が出ます。修正は記録に残ります）',
              run: () => showHistory('all', '直したい会計の［編集］か［取消］を押してください。緑の枠が自分の直前の会計です。'),
            }
          : {
              label: '📋 前の会計が違っていた',
              desc: 'あ、間違えてた…（直前より前の会計）→［問題報告］で管理者に知らせる',
              run: () => showHistory('all', '違っていた会計の［問題報告］を押して、何が違うかを書いてください。管理者が確認して直します。'),
            },
        {
          label: '📝 メモを残す',
          desc: 'あとで見返したいことを会計に書いておく（例：整理券の番号、お客さんの要望）',
          run: () => showHistory('all', 'メモを残したい会計の［メモ］を押してください。'),
        },
      ],
    },
  ];
  if (admin) {
    sections.push({
      title: '管理者の作業',
      commands: [
        {
          label: `🔔 未解決の報告を見る（${state.openIssueCount}件）`,
          desc: 'スタッフからの問題報告。会計の［記録］から直して［解決にする］',
          run: () => showHistory('issues', '会計の［記録］を開くと、報告の内容とコメントが見られます。直したら［解決にする］を押してください。'),
        },
        {
          label: '⚙ 管理画面を開く',
          desc: 'メニュー・品切れの変更、売上の集計・CSV、アカウント',
          run: openAdminScreen,
        },
      ],
    });
  }
  sections.push({
    title: '会計の進め方・その他',
    commands: [
      {
        label: `⚡ プロモードを${isPro() ? 'OFF' : 'ON'}にする`,
        desc: '預り金の入力を省き、合計表示 → 完了 の2ステップで会計する（ちょうど受け取りのとき）',
        run: () => setPro(!isPro()),
      },
      { label: '★ ブックマークした会計', desc: '☆ を付けた会計だけを表示', run: () => showHistory('bookmarked') },
      { label: '🔑 自分のパスワードを変更', desc: '渡された初期パスワードは、最初に変えてください', run: openPasswordDialog },
      {
        label: '⬇ 未送信データを書き出す',
        desc: `端末に残っている未送信の会計（${getQueue().length}件）を JSON ファイルに保存`,
        run: downloadQueueBackup,
      },
    ],
  });

  const roleNote = document.createElement('p');
  roleNote.className = 'help-role';
  roleNote.textContent = admin
    ? '管理者でログイン中：会計もでき、すべての会計を編集・取消できます。'
    : 'スタッフでログイン中：直前の会計は自分で直せます。それより前は管理者に問題報告します。';
  body.appendChild(roleNote);

  for (const section of sections) {
    const heading = document.createElement('h3');
    heading.className = 'help-section-title';
    heading.textContent = section.title;
    body.appendChild(heading);
    const list = document.createElement('div');
    list.className = 'command-list';
    for (const cmd of section.commands) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn command-btn';
      btn.innerHTML = `<span class="command-label">${escapeHtml(cmd.label)}</span><span class="command-desc">${escapeHtml(cmd.desc)}</span>`;
      btn.addEventListener('click', () => {
        close(true);
        cmd.run();
      });
      list.appendChild(btn);
    }
    body.appendChild(list);
  }

  const usage = document.createElement('details');
  usage.className = 'help-usage';
  usage.innerHTML = '<summary>使い方</summary><ul class="help-usage-list"></ul>';
  [
    '通常：商品を選ぶ → 預り金を入力して［確定］→ お釣りを渡して［完了］',
    'プロモード：商品を選ぶ → 合計を受け取って［完了］（お釣りなし。枠がオレンジになります）',
    'お釣り画面の［← 預り金を修正］［← 商品を修正］で戻って直せます。もう一度確定すると、同じ会計が書き換わります',
    '画面の枠が赤いときはオフラインです。会計は続けられ、つながったら自動で送信されます',
    admin
      ? '管理者はどの会計も直せます。押し間違いを防ぐため、直前の会計以外を直すときは中身を確認するダイアログが出ます'
      : 'スタッフは自分の直前の会計だけ編集・取消できます。それより前は［問題報告］で管理者に知らせてください',
      'オフライン中の会計は、つながって送信したときにログインしている人の会計として記録されます',
  ].forEach((text) => {
    const li = document.createElement('li');
    li.textContent = text;
    usage.querySelector('ul').appendChild(li);
  });
  body.appendChild(usage);
}

/* ---------- ログアウト ---------- */

async function handleLogout() {
  const net = getNetState();
  if (net.pending + net.errors > 0) {
    const ok = await confirmDialog(
      `まだ送信していない会計が ${net.pending + net.errors} 件あります。\n` +
        'ログアウトしてもこの端末には残り、次にログインしたときに送信されます。\n' +
        '念のため控えのファイルを保存してからログアウトしますか？',
      { okLabel: '控えを保存してログアウト' }
    );
    if (!ok) return;
    downloadQueueBackup();
  } else if (hasCheckoutInProgress() && !(await confirmDialog('会計の途中です。ログアウトしますか？', { okLabel: 'ログアウト' }))) {
    return;
  }
  logout();
}

/* ---------- Init ---------- */

async function loadMenu() {
  try {
    const items = await getMenu();
    cacheMenu(items);
    return items;
  } catch (err) {
    const cached = getCachedMenu();
    if (cached) {
      showToast('オフラインのため、前回読み込んだメニューを使います', 'info');
      return cached;
    }
    showToast(err.message);
    return [];
  }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch(() => {
    // Service Worker が使えない環境（http の別ホストなど）でも、オフラインのキューは動く
  });
}

async function init() {
  startNetMonitor();
  subscribeNet(renderNetBadge);
  subscribeMode(renderProBadge);

  state.menuItems = await loadMenu();
  initCheckout({
    menuItems: state.menuItems,
    showToast,
    onSaved: () => {
      if (state.activeTab === 'history') loadHistory();
    },
  });

  el.sidebarTabs.forEach((tabEl) => {
    tabEl.addEventListener('click', () => {
      if (tabEl.dataset.tab === 'history') el.historyFilter.value = 'all';
      showTab(tabEl.dataset.tab);
    });
  });
  el.historyFilter.addEventListener('change', renderHistory);
  // 管理画面へ移るときは、会計の途中なら確かめる
  document.getElementById('adminNavLink').addEventListener('click', (e) => {
    e.preventDefault();
    openAdminScreen();
  });
  document.getElementById('historyReloadBtn').addEventListener('click', () => {
    flushQueue();
    loadHistory();
  });
  document.getElementById('helpBtn').addEventListener('click', openHelp);
  document.getElementById('logoutBtn').addEventListener('click', handleLogout);

  // 未送信の会計が送れたら履歴を更新する
  onOrderSynced(() => {
    if (state.activeTab === 'history') loadHistory();
  });
  // オンラインに戻ったとき、メニューを取り直す（オフライン中に起動した場合）
  subscribeNet((net) => {
    if (net.online && state.menuItems.length === 0) {
      loadMenu().then((items) => {
        state.menuItems = items;
        setMenuItems(items);
      });
    }
  });

  try {
    const { role, user } = await getSession();
    state.role = role;
    state.user = user;
    storageSet('last_role', role);
    storageSet('last_user', user);
  } catch {
    // オフラインで開いたときは、前回のロール・ユーザーで表示する（権限はサーバーが毎回確認する）
  }
  setQueueOwner(state.user?.id ?? null);
  document.getElementById('adminNavLink').hidden = state.role !== 'admin';
  refreshOpenIssueCount();
  document.getElementById('userBadge').textContent = state.user
    ? `${state.user.display_name}（${state.user.login_id}）・${state.role === 'admin' ? '管理者' : 'スタッフ'}`
    : '';

  registerServiceWorker();
}

init().catch((err) => showToast(err.message));

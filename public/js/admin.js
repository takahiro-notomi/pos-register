import {
  getMenu,
  createMenuItem,
  updateMenuItem,
  deleteMenuItem,
  getSales,
  salesExportUrl,
  changeOwnPassword,
  getUsers,
  createUser,
  updateUser,
  getSession,
  logout,
  getIssues,
  getOrders,
  updateOrder,
  cancelOrder,
} from './api.js';
import { createToast } from './toast.js';
import { escapeHtml } from './escape.js';
import { formatTime, kindLabel, roleLabel, summarizeItems, openOrderThread, confirmDialog, promptDialog } from './order-ui.js';
import { openOrderEditor } from './order-editor.js';

const state = {
  me: null,
  activeTab: 'menu',
  menuItems: [],
  editingId: null,
};

const el = {
  sidebarTabs: document.querySelectorAll('.sidebar-tab'),
  tabMenu: document.getElementById('tabMenu'),
  tabSales: document.getElementById('tabSales'),
  tabIssues: document.getElementById('tabIssues'),
  issueFilter: document.getElementById('issueFilter'),
  issueAdminList: document.getElementById('issueAdminList'),
  issueCount: document.getElementById('issueCount'),
  tabAccounts: document.getElementById('tabAccounts'),
  userAddForm: document.getElementById('userAddForm'),
  userList: document.getElementById('userList'),
  ownPasswordForm: document.getElementById('ownPasswordForm'),

  menuAddForm: document.getElementById('menuAddForm'),
  newItemName: document.getElementById('newItemName'),
  newItemPrice: document.getElementById('newItemPrice'),
  newItemCategory: document.getElementById('newItemCategory'),
  menuAdminList: document.getElementById('menuAdminList'),

  salesFrom: document.getElementById('salesFrom'),
  salesTo: document.getElementById('salesTo'),
  salesRunBtn: document.getElementById('salesRunBtn'),
  salesExportLink: document.getElementById('salesExportLink'),
  salesSummaryCards: document.getElementById('salesSummaryCards'),
  salesItemList: document.getElementById('salesItemList'),

};

function yen(n) {
  return `¥${n.toLocaleString('ja-JP')}`;
}

const showToast = createToast();

/* ---------- タブ切り替え ---------- */

function showTab(tab) {
  state.activeTab = tab;
  el.tabMenu.hidden = tab !== 'menu';
  el.tabSales.hidden = tab !== 'sales';
  el.tabIssues.hidden = tab !== 'issues';
  el.tabAccounts.hidden = tab !== 'accounts';

  el.sidebarTabs.forEach((tabEl) => {
    tabEl.classList.toggle('active', tabEl.dataset.tab === tab);
  });

  if (tab === 'menu') loadMenuAdmin();
  if (tab === 'issues') loadIssues();
  if (tab === 'accounts') loadUsers();
}

/* ---------- メニュー管理タブ ---------- */

function buildMenuAdminRow(item) {
  const row = document.createElement('div');
  row.className = 'card menu-admin-row';

  if (state.editingId === item.id) {
    row.innerHTML = `
      <input type="text" class="edit-name" value="${escapeHtml(item.name)}" />
      <input type="number" class="edit-price" value="${item.price}" min="1" step="1" />
      <input type="text" class="edit-category" value="${escapeHtml(item.category)}" />
      <span class="badge ${item.is_soldout ? 'badge-cancelled' : 'badge-done'}">${item.is_soldout ? '品切れ' : '販売中'}</span>
      <button class="btn btn-accent save-btn">保存</button>
      <button class="btn cancel-btn">キャンセル</button>
    `;
    row.querySelector('.save-btn').addEventListener('click', async () => {
      const name = row.querySelector('.edit-name').value;
      const price = Number(row.querySelector('.edit-price').value);
      const category = row.querySelector('.edit-category').value;
      try {
        await updateMenuItem(item.id, { name, price, category });
        state.editingId = null;
        await loadMenuAdmin();
      } catch (err) {
        showToast(err.message);
      }
    });
    row.querySelector('.cancel-btn').addEventListener('click', () => {
      state.editingId = null;
      renderMenuAdminList();
    });
    return row;
  }

  row.innerHTML = `
    <div class="menu-admin-name">${escapeHtml(item.name)}</div>
    <div class="menu-admin-price">${yen(item.price)}</div>
    <div class="menu-admin-category">${escapeHtml(item.category)}</div>
    <span class="badge ${item.is_soldout ? 'badge-cancelled' : 'badge-done'} soldout-toggle-btn" role="button" tabindex="0">${item.is_soldout ? '品切れ' : '販売中'}</span>
    <button class="btn edit-btn">編集</button>
    <button class="btn btn-danger delete-btn">削除</button>
  `;

  row.querySelector('.soldout-toggle-btn').addEventListener('click', async () => {
    try {
      await updateMenuItem(item.id, { is_soldout: !item.is_soldout });
      await loadMenuAdmin();
    } catch (err) {
      showToast(err.message);
    }
  });

  row.querySelector('.edit-btn').addEventListener('click', () => {
    state.editingId = item.id;
    renderMenuAdminList();
  });

  row.querySelector('.delete-btn').addEventListener('click', async () => {
    if (!(await confirmDialog(`「${item.name}」を削除しますか？`, { okLabel: '削除する', danger: true }))) return;
    try {
      await deleteMenuItem(item.id);
      await loadMenuAdmin();
    } catch (err) {
      showToast(err.message);
    }
  });

  return row;
}

function renderMenuAdminList() {
  el.menuAdminList.innerHTML = '';
  if (state.menuItems.length === 0) {
    el.menuAdminList.innerHTML = '<div class="history-empty">商品がまだありません</div>';
    return;
  }
  for (const item of state.menuItems) {
    el.menuAdminList.appendChild(buildMenuAdminRow(item));
  }
}

async function loadMenuAdmin() {
  try {
    state.menuItems = await getMenu();
    renderMenuAdminList();
  } catch (err) {
    showToast(err.message);
  }
}

async function handleAddMenuItem(e) {
  e.preventDefault();
  const name = el.newItemName.value;
  const price = Number(el.newItemPrice.value);
  const category = el.newItemCategory.value;
  try {
    await createMenuItem({ name, price, category });
    el.menuAddForm.reset();
    await loadMenuAdmin();
  } catch (err) {
    showToast(err.message);
  }
}

/* ---------- 報告タブ ---------- */

function buildOrderSummary(order) {
  if (!order) return '<span class="issue-meta">（会計が見つかりません）</span>';
  const status = order.status === 'completed' ? '' : ' ・ 取消済み';
  return `#${order.id} ${summarizeItems(order.items)} <strong>${yen(order.total)}</strong>
    <span class="issue-meta">${formatTime(order.created_at)}${order.mode === 'pro' ? ' ・ ⚡プロ' : ''}${order.offline ? ' ・ オフライン会計' : ''}${status}</span>`;
}

function editOrder(order) {
  openOrderEditor({
    title: `会計 #${order.id} を編集`,
    order,
    menuItems: state.menuItems,
    showToast,
    note: '保存すると修正記録に残ります。報告を解決にするのを忘れずに。',
    onSave: async (payload) => {
      const updated = await updateOrder(order.id, { ...payload, revision: order.revision, reason: 'edit' });
      await loadIssues();
      openThread(updated);
    },
  });
}

function openThread(order) {
  const actions = [];
  if (order.status === 'completed') {
    actions.push({ label: '編集', className: 'btn-accent', onClick: () => editOrder(order) });
    actions.push({
      label: '取消',
      className: 'btn-danger',
      onClick: async () => {
        if (!(await confirmDialog(`会計 #${order.id} を取り消しますか？（売上から外れます）`, { okLabel: '取り消す', danger: true }))) return;
        try {
          await cancelOrder(order.id, order.revision);
          showToast(`会計 #${order.id} を取り消しました`, 'info');
        } catch (err) {
          showToast(err.message);
        }
        loadIssues();
      },
    });
  }
  openOrderThread({ order, isAdmin: true, showToast, actions, onChanged: loadIssues });
}

async function loadIssues() {
  const filter = el.issueFilter.value;
  try {
    if (state.menuItems.length === 0) state.menuItems = await getMenu();
    const [orders, openIssues] = await Promise.all([getOrders(), getIssues({ status: 'open' })]);
    const ordersById = new Map(orders.map((o) => [o.id, o]));
    el.issueCount.hidden = openIssues.length === 0;
    el.issueCount.textContent = String(openIssues.length);

    el.issueAdminList.innerHTML = '';
    if (filter === 'bookmarked') {
      const bookmarked = orders.filter((o) => o.bookmarked).sort((a, b) => b.id - a.id);
      if (bookmarked.length === 0) {
        el.issueAdminList.innerHTML = '<div class="history-empty">★ を付けた会計はありません</div>';
      }
      for (const order of bookmarked) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'card issue-admin-row';
        row.innerHTML = `<span class="issue-admin-main">★ ${buildOrderSummary(order)}</span>`;
        row.addEventListener('click', () => openThread(order));
        el.issueAdminList.appendChild(row);
      }
      return;
    }

    const issues = filter === 'open' ? openIssues : await getIssues(filter === 'all' ? {} : { status: filter });
    if (issues.length === 0) {
      el.issueAdminList.innerHTML = `<div class="history-empty">${filter === 'open' ? '未解決の報告はありません' : '報告はありません'}</div>`;
    }
    for (const issue of issues) {
      const order = ordersById.get(issue.order_id);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'card issue-admin-row';
      row.innerHTML = `
        <span class="badge ${issue.kind === 'report' ? 'badge-report' : 'badge-memo'}">${kindLabel(issue.kind)}</span>
        <span class="badge ${issue.status === 'open' ? 'badge-open' : 'badge-closed'}">${issue.status === 'open' ? '未解決' : '解決済み'}</span>
        <span class="issue-admin-main">
          <span class="issue-meta">#${issue.id} ・ ${escapeHtml(issue.author_name || roleLabel(issue.author_role))} ・ ${formatTime(issue.created_at)} ・ コメント ${issue.comment_count}</span>
          <p class="issue-admin-body"></p>
          <span class="issue-meta">会計 ${buildOrderSummary(order)}</span>
        </span>
      `;
      row.querySelector('.issue-admin-body').textContent = issue.body;
      if (order) row.addEventListener('click', () => openThread(order));
      el.issueAdminList.appendChild(row);
    }
  } catch (err) {
    showToast(err.message);
  }
}

/* ---------- 売上タブ ---------- */

function renderSummaryCard(label, value) {
  const card = document.createElement('div');
  card.className = 'card summary-card';
  card.innerHTML = `
    <div class="summary-card-label">${label}</div>
    <div class="summary-card-value">${value}</div>
  `;
  return card;
}

function updateExportLink() {
  const from = el.salesFrom.value;
  const to = el.salesTo.value;
  el.salesExportLink.href = from && to ? salesExportUrl(from, to) : '#';
}

async function loadSalesReport() {
  const from = el.salesFrom.value;
  const to = el.salesTo.value;
  if (!from || !to) {
    showToast('期間を指定してください');
    return;
  }
  if (from > to) {
    showToast('開始日は終了日より前にしてください');
    return;
  }

  try {
    const summary = await getSales(from, to);

    el.salesSummaryCards.innerHTML = '';
    el.salesSummaryCards.appendChild(renderSummaryCard('期間の合計売上', yen(summary.total_revenue)));
    el.salesSummaryCards.appendChild(renderSummaryCard('会計件数', `${summary.order_count}件`));

    el.salesItemList.innerHTML = '';
    if (summary.items.length === 0) {
      el.salesItemList.innerHTML = '<div class="history-empty">販売実績はまだありません</div>';
    } else {
      for (const { name, quantity } of summary.items) {
        const row = document.createElement('div');
        row.className = 'card summary-item-row';
        row.innerHTML = `<span>${escapeHtml(name)}</span><span class="summary-item-qty">${quantity}</span>`;
        el.salesItemList.appendChild(row);
      }
    }

    updateExportLink();
  } catch (err) {
    showToast(err.message);
  }
}

/* ---------- アカウントタブ（貸与版） ---------- */

const ROLE_LABELS = { staff: 'スタッフ', admin: '管理者' };

function buildUserRow(user) {
  const isSelf = state.me?.id === user.id;
  const row = document.createElement('div');
  row.className = 'card account-row' + (user.active ? '' : ' is-inactive');
  row.innerHTML = `
    <span class="badge ${user.role === 'admin' ? 'badge-report' : 'badge-done'}">${ROLE_LABELS[user.role]}</span>
    <span class="account-name"><strong>${escapeHtml(user.display_name)}</strong>
      <span class="issue-meta">ID: ${escapeHtml(user.login_id)}${isSelf ? '（あなた）' : ''} ・ 最終ログイン ${user.last_login_at ? formatTime(user.last_login_at) : 'なし'}</span></span>
    ${user.active ? '' : '<span class="badge badge-cancelled">無効</span>'}
    <div class="history-actions"></div>
  `;
  const actions = row.querySelector('.history-actions');
  const button = (label, className, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${className}`;
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    actions.appendChild(btn);
  };

  if (!isSelf) {
    button(user.active ? '無効にする' : '有効にする', user.active ? 'btn-danger' : '', async () => {
      if (user.active && !(await confirmDialog(`${user.display_name}（${user.login_id}）を無効にしますか？ログイン中の端末もログアウトされます`, { okLabel: '無効にする', danger: true }))) return;
      await saveUser(user.id, { active: !user.active });
    });
    button(user.role === 'admin' ? 'スタッフにする' : '管理者にする', '', async () => {
      const next = user.role === 'admin' ? 'staff' : 'admin';
      if (!(await confirmDialog(`${user.display_name} を${ROLE_LABELS[next]}にしますか？`, { okLabel: '変更する' }))) return;
      await saveUser(user.id, { role: next });
    });
    button('パスワード再設定', '', async () => {
      const password = await promptDialog(`${user.display_name}（${user.login_id}）の新しいパスワード（10文字以上）`, { title: 'パスワード再設定', type: 'password' });
      if (!password) return;
      const current = await promptDialog('確認のため、あなた（管理者）の現在のパスワードを入力してください', { title: '本人確認', type: 'password' });
      if (!current) return;
      await saveUser(user.id, { password, current_password: current }, 'パスワードを再設定しました。本人に伝えてください');
    });
  }
  return row;
}

async function saveUser(id, payload, message = '変更しました') {
  try {
    await updateUser(id, payload);
    showToast(message, 'info');
  } catch (err) {
    showToast(err.message);
  }
  loadUsers();
}

async function loadUsers() {
  try {
    const users = await getUsers();
    el.userList.innerHTML = '';
    for (const user of users) el.userList.appendChild(buildUserRow(user));
  } catch (err) {
    showToast(err.message);
  }
}

async function handleAddUser(e) {
  e.preventDefault();
  try {
    await createUser({
      role: document.getElementById('newUserRole').value,
      login_id: document.getElementById('newUserLoginId').value.trim(),
      display_name: document.getElementById('newUserName').value,
      password: document.getElementById('newUserPassword').value,
    });
    el.userAddForm.reset();
    showToast('アカウントを追加しました', 'info');
    loadUsers();
  } catch (err) {
    showToast(err.message);
  }
}

async function handleChangeOwnPassword(e) {
  e.preventDefault();
  const next = document.getElementById('ownNewPassword').value;
  if (next !== document.getElementById('ownNewPasswordConfirm').value) {
    showToast('新しいパスワードが確認用と一致しません');
    return;
  }
  try {
    await changeOwnPassword({ current_password: document.getElementById('ownCurrentPassword').value, new_password: next });
    el.ownPasswordForm.reset();
    showToast('パスワードを変更しました（ほかの端末のログインは切れます）', 'info');
  } catch (err) {
    document.getElementById('ownCurrentPassword').value = '';
    showToast(err.message);
  }
}

/* ---------- Init ---------- */

function init() {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  el.salesFrom.value = today;
  el.salesTo.value = today;
  updateExportLink();

  el.sidebarTabs.forEach((tabEl) => {
    tabEl.addEventListener('click', () => showTab(tabEl.dataset.tab));
  });

  el.menuAddForm.addEventListener('submit', handleAddMenuItem);
  el.salesRunBtn.addEventListener('click', loadSalesReport);
  el.issueFilter.addEventListener('change', loadIssues);
  document.getElementById('issueReloadBtn').addEventListener('click', loadIssues);
  el.userAddForm.addEventListener('submit', handleAddUser);
  el.ownPasswordForm.addEventListener('submit', handleChangeOwnPassword);
  getSession()
    .then(({ user }) => {
      state.me = user;
    })
    .catch(() => {});
  el.salesFrom.addEventListener('change', updateExportLink);
  el.salesTo.addEventListener('change', updateExportLink);
  document.getElementById('logoutBtn').addEventListener('click', logout);

  loadMenuAdmin();
  // 未解決の件数をタブに出す
  getIssues({ status: 'open' })
    .then((issues) => {
      el.issueCount.hidden = issues.length === 0;
      el.issueCount.textContent = String(issues.length);
    })
    .catch(() => {});
}

init();

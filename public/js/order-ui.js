import { escapeHtml } from './escape.js';
import { getIssues, getIssue, createIssue, addIssueComment, setIssueStatus, getRevisions } from './api.js';

// レジ画面と管理画面で共通に使う表示部品（商品リスト・ダイアログ・問題報告）

export function yen(n) {
  return `¥${Number(n).toLocaleString('ja-JP')}`;
}

export function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const today = new Date();
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === today.toDateString() ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

/**
 * 「商品名 何個」を1行ずつ文字だけで並べる（預り金・お釣り・プロモードの合計画面）
 * lines: [{name, quantity}]
 */
export function renderOrderLines(container, lines) {
  container.innerHTML = '';
  for (const line of lines) {
    const row = document.createElement('div');
    row.className = 'order-line';
    row.textContent = `${line.name}　${line.quantity}個`;
    container.appendChild(row);
  }
}

export function summarizeItems(items) {
  return items.map((i) => `${escapeHtml(i.name)}×${i.quantity}`).join(', ');
}

/**
 * ダイアログを開く。beforeClose が false（または false になる Promise）を返すと閉じない（未保存の確認などに使う）
 * 戻り値: { dialog, body, footer, close }
 */
export function openDialog({ title, wide = false, beforeClose = null, onClose = null }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'app-dialog' + (wide ? ' app-dialog-wide' : '');
  dialog.innerHTML = `
    <div class="app-dialog-header">
      <h2 class="app-dialog-title">${escapeHtml(title)}</h2>
      <button type="button" class="btn app-dialog-close" aria-label="閉じる">✕</button>
    </div>
    <div class="app-dialog-body"></div>
    <div class="app-dialog-footer"></div>
  `;
  document.body.appendChild(dialog);

  // iPhone・iPad でキーボードが出たとき、見えている高さに合わせてダイアログを縮め、
  // 入力中の欄を画面の中に出す（100vh はキーボードの分を引いてくれないため）
  const viewport = window.visualViewport;
  const fitToViewport = () => {
    if (!viewport) return;
    document.documentElement.style.setProperty('--app-vh', `${Math.round(viewport.height)}px`);
    document.documentElement.style.setProperty('--app-vt', `${Math.round(viewport.offsetTop)}px`);
    // キーボードが出ている（見えている高さが大きく減った）ときは、ダイアログを見えている範囲の上に寄せる
    document.documentElement.classList.toggle('keyboard-open', window.innerHeight - viewport.height > 120);
    // 見えている範囲が変わったら（キーボードが出た・回転した）、入力中の欄を見える位置に出し直す
    const focused = document.activeElement;
    if (focused && dialog.contains(focused) && focused.matches('input, select, textarea')) {
      requestAnimationFrame(() => focused.scrollIntoView({ block: 'nearest' }));
    }
  };
  const revealFocused = (e) => {
    if (e.target.matches('input, select, textarea')) {
      setTimeout(() => e.target.scrollIntoView({ block: 'center', behavior: 'smooth' }), 300);
    }
  };
  fitToViewport();
  viewport?.addEventListener('resize', fitToViewport);
  viewport?.addEventListener('scroll', fitToViewport);
  dialog.addEventListener('focusin', revealFocused);

  let closed = false;
  const close = async (force = false) => {
    if (closed) return true;
    if (!force && beforeClose && (await beforeClose()) === false) return false;
    if (closed) return true;
    closed = true;
    viewport?.removeEventListener('resize', fitToViewport);
    viewport?.removeEventListener('scroll', fitToViewport);
    if (!document.querySelector('dialog[open]')) document.documentElement.classList.remove('keyboard-open');
    dialog.close();
    dialog.remove();
    onClose?.();
    return true;
  };
  dialog.querySelector('.app-dialog-close').addEventListener('click', () => close());
  // Esc キーでも同じ確認を通す
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  dialog.showModal();

  return {
    dialog,
    body: dialog.querySelector('.app-dialog-body'),
    footer: dialog.querySelector('.app-dialog-footer'),
    close,
  };
}

/*
 * ブラウザの confirm / prompt / alert の代わり。
 * ホーム画面に追加したアプリやキオスク表示、一部の埋め込みブラウザでは confirm() が何も出さずに
 * 「いいえ」を返すことがあるため、アプリ自身のダイアログで確かめる。
 */
function smallDialog(title, message) {
  const handle = openDialog({ title });
  handle.dialog.classList.add('app-dialog-small');
  const p = document.createElement('p');
  p.className = 'app-dialog-message';
  p.textContent = message;
  handle.body.appendChild(p);
  return handle;
}

function footerButton(footer, label, className) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `btn ${className}`;
  btn.textContent = label;
  footer.appendChild(btn);
  return btn;
}

/** はい／いいえ。true か false で解決する（✕・Esc は false） */
export function confirmDialog(message, { title = '確認', okLabel = 'OK', cancelLabel = 'やめる', danger = false } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    const finish = (value) => {
      if (answered) return;
      answered = true;
      resolve(value);
    };
    const handle = openDialog({ title, onClose: () => finish(false) });
    handle.dialog.classList.add('app-dialog-small');
    const p = document.createElement('p');
    p.className = 'app-dialog-message';
    p.textContent = message;
    handle.body.appendChild(p);
    footerButton(handle.footer, cancelLabel, '').addEventListener('click', () => {
      finish(false);
      handle.close(true);
    });
    const ok = footerButton(handle.footer, okLabel, danger ? 'btn-danger' : 'btn-accent');
    ok.addEventListener('click', () => {
      finish(true);
      handle.close(true);
    });
    ok.focus();
  });
}

/** 文字を入力してもらう。入力された文字か、やめたら null で解決する */
export function promptDialog(message, { title = '入力', okLabel = 'OK', type = 'text' } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    const finish = (value) => {
      if (answered) return;
      answered = true;
      resolve(value);
    };
    const handle = smallDialog(title, message);
    handle.close = ((close) => async (force) => {
      const closed = await close(force);
      if (closed) finish(null);
      return closed;
    })(handle.close);
    handle.dialog.addEventListener('close', () => finish(null));
    const input = document.createElement('input');
    input.type = type;
    input.className = 'issue-textarea';
    input.autocomplete = type === 'password' ? 'off' : 'on';
    handle.body.appendChild(input);
    const submit = () => {
      finish(input.value === '' ? null : input.value);
      handle.dialog.close();
      handle.dialog.remove();
    };
    footerButton(handle.footer, 'やめる', '').addEventListener('click', () => {
      finish(null);
      handle.dialog.close();
      handle.dialog.remove();
    });
    footerButton(handle.footer, okLabel, 'btn-accent').addEventListener('click', submit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
    });
    input.focus();
  });
}

/** お知らせ。閉じたら解決する */
export function alertDialog(message, { title = 'お知らせ' } = {}) {
  return new Promise((resolve) => {
    const handle = openDialog({ title, onClose: resolve });
    handle.dialog.classList.add('app-dialog-small');
    const p = document.createElement('p');
    p.className = 'app-dialog-message';
    p.textContent = message;
    handle.body.appendChild(p);
    footerButton(handle.footer, 'OK', 'btn-accent').addEventListener('click', () => handle.close(true));
  });
}

const KIND_LABELS = { report: '問題報告', memo: 'メモ' };
const ROLE_LABELS = { staff: 'スタッフ', admin: '管理者', system: 'システム' };
const REASON_LABELS = { in_checkout: '会計中の修正', edit: '修正', cancel: '取消' };

export function kindLabel(kind) {
  return KIND_LABELS[kind] || kind;
}

export function roleLabel(role) {
  return ROLE_LABELS[role] || role;
}

/**
 * 問題報告・メモを書くダイアログ。保存できたら onDone(issue)
 */
export function openIssueComposer({ order, kind, onDone, showToast }) {
  let dirty = false;
  const { body, footer, close } = openDialog({
    title: `会計 #${order.id} に${kindLabel(kind)}を書く`,
    beforeClose: () => !dirty || confirmDialog('書きかけの内容は保存されていません。閉じますか？', { okLabel: '閉じる', danger: true }),
  });
  body.innerHTML = `
    <div class="issue-order-summary">${summarizeItems(order.items)}<strong>${yen(order.total)}</strong></div>
    <label class="field-label">
      ${kind === 'report' ? '何が間違っていたか（管理者が確認して修正します）' : 'メモ（あとで見返すため）'}
      <textarea class="issue-textarea" maxlength="1000" rows="5"></textarea>
    </label>
  `;
  const textarea = body.querySelector('textarea');
  textarea.addEventListener('input', () => {
    dirty = textarea.value.trim() !== '';
  });
  footer.innerHTML = `<button type="button" class="btn btn-accent">${kindLabel(kind)}を保存</button>`;
  const saveBtn = footer.querySelector('button');
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    try {
      const issue = await createIssue({ order_id: order.id, kind, body: textarea.value });
      dirty = false;
      close(true);
      onDone?.(issue);
    } catch (err) {
      showToast(err.message);
      saveBtn.disabled = false;
    }
  });
  textarea.focus();
}

function buildIssueCard(issue, { isAdmin, onChanged, showToast }) {
  const card = document.createElement('section');
  card.className = `issue-card issue-${issue.status}`;
  card.innerHTML = `
    <div class="issue-card-head">
      <span class="badge ${issue.kind === 'report' ? 'badge-report' : 'badge-memo'}">${kindLabel(issue.kind)}</span>
      <span class="badge ${issue.status === 'open' ? 'badge-open' : 'badge-closed'}">${issue.status === 'open' ? '未解決' : '解決済み'}</span>
      <span class="issue-meta">#${issue.id} ・ ${escapeHtml(issue.author_name || roleLabel(issue.author_role))} ・ ${formatTime(issue.created_at)}</span>
    </div>
    <p class="issue-body"></p>
    <div class="issue-comments"></div>
    <div class="issue-comment-form">
      <textarea class="issue-textarea" maxlength="1000" rows="2" placeholder="コメントを書く"></textarea>
      <div class="issue-actions">
        <button type="button" class="btn comment-btn">コメント</button>
        ${isAdmin ? `<button type="button" class="btn status-btn">${issue.status === 'open' ? '解決にする' : '再開する'}</button>` : ''}
      </div>
    </div>
  `;
  card.querySelector('.issue-body').textContent = issue.body;

  const commentsEl = card.querySelector('.issue-comments');
  for (const c of issue.comments || []) {
    const row = document.createElement('div');
    row.className = 'issue-comment';
    row.innerHTML = `<div class="issue-meta">${escapeHtml(c.author_name || roleLabel(c.author_role))} ・ ${formatTime(c.created_at)}</div><p></p>`;
    row.querySelector('p').textContent = c.body;
    commentsEl.appendChild(row);
  }

  const textarea = card.querySelector('textarea');
  card.querySelector('.comment-btn').addEventListener('click', async () => {
    if (textarea.value.trim() === '') return;
    try {
      await addIssueComment(issue.id, textarea.value);
      onChanged();
    } catch (err) {
      showToast(err.message);
    }
  });
  card.querySelector('.status-btn')?.addEventListener('click', async () => {
    try {
      await setIssueStatus(issue.id, issue.status === 'open' ? 'closed' : 'open');
      onChanged();
    } catch (err) {
      showToast(err.message);
    }
  });
  return card;
}

function describeRevision(rev) {
  const totalChange = rev.before.total !== rev.after.total ? `${yen(rev.before.total)} → ${yen(rev.after.total)}` : yen(rev.after.total);
  const items = (o) => o.items.map((i) => `${i.name}×${i.quantity}`).join(', ');
  const itemChange = items(rev.before) !== items(rev.after) ? `（${items(rev.before)} → ${items(rev.after)}）` : '';
  const receivedChange =
    rev.before.received_amount !== rev.after.received_amount
      ? ` 預り金 ${yen(rev.before.received_amount)} → ${yen(rev.after.received_amount)}`
      : '';
  return `${REASON_LABELS[rev.reason] || rev.reason}：${totalChange}${itemChange}${receivedChange}`;
}

/**
 * 会計に付いた報告・メモ・修正記録をまとめて見るダイアログ（コメント・解決もここから）
 * actions: [{label, className, onClick}] を下部に並べる（編集・取消など）
 */
export async function openOrderThread({ order, isAdmin, showToast, actions = [], onChanged }) {
  const { body, footer, close } = openDialog({ title: `会計 #${order.id} の記録`, wide: true, onClose: onChanged });

  footer.innerHTML = '';
  for (const action of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${action.className || ''}`;
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      close(true);
      action.onClick();
    });
    footer.appendChild(btn);
  }

  async function render() {
    body.innerHTML = '<div class="history-empty">読み込み中…</div>';
    try {
      const [summaries, revisions] = await Promise.all([getIssues({ order_id: order.id }), getRevisions(order.id)]);
      const issues = await Promise.all(summaries.map((s) => getIssue(s.id)));

      body.innerHTML = `
        <div class="issue-order-summary">
          ${summarizeItems(order.items)}
          <strong>${yen(order.total)}</strong>
          <span class="issue-meta">預り金 ${yen(order.received_amount)} ・ お釣り ${yen(order.change_amount)} ・ ${formatTime(order.created_at)}</span>
        </div>
        <h3 class="thread-subheading">修正記録</h3>
        <ul class="revision-list"></ul>
        <h3 class="thread-subheading">報告・メモ</h3>
        <div class="issue-list"></div>
      `;
      const revList = body.querySelector('.revision-list');
      if (revisions.length === 0) {
        revList.innerHTML = '<li class="issue-meta">修正はありません</li>';
      }
      for (const rev of revisions) {
        const li = document.createElement('li');
        li.textContent = `${formatTime(rev.created_at)} ${rev.actor_name || roleLabel(rev.actor_role)}：${describeRevision(rev)}`;
        revList.appendChild(li);
      }
      const list = body.querySelector('.issue-list');
      if (issues.length === 0) {
        list.innerHTML = '<div class="issue-meta">報告・メモはありません</div>';
      }
      for (const issue of issues) {
        list.appendChild(buildIssueCard(issue, { isAdmin, showToast, onChanged: render }));
      }
    } catch (err) {
      body.innerHTML = '';
      showToast(err.message);
    }
  }
  await render();
}

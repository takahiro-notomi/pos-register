import { escapeHtml } from './escape.js';
import { openDialog, confirmDialog, yen } from './order-ui.js';

// 会計の編集画面（レジ画面・管理画面で共通）。
// 注文の行ごとに [商品名][個数] と [変更][削除]、預り金と [変更]、[保存]。
// 保存せずに閉じようとすると確認する（✕・Esc・ページ移動）。

const MAX_QUANTITY = 99;
const MAX_RECEIVED = 1000000;

/**
 * @param {object} opts
 * @param {string} opts.title
 * @param {{items: Array<{menu_item_id:number,name:string,price:number,quantity:number}>, received_amount:number, total:number, mode:string}} opts.order
 * @param {Array} opts.menuItems  メニュー一覧（商品の変更・追加の候補）
 * @param {(payload: {items: Array<{menu_item_id:number, quantity:number}>, received_amount: number}) => Promise<any>} opts.onSave
 * @param {(message: string) => void} opts.showToast
 * @param {string} [opts.note]  画面上部に出す注意書き
 */
export function openOrderEditor({ title, order, menuItems, onSave, showToast, note = '' }) {
  // 元の会計にあった商品は会計時の単価を使う（メニューの価格が変わっていても）
  const originalPrices = new Map(order.items.map((i) => [i.menu_item_id, i.price]));
  const menuById = new Map(menuItems.map((m) => [m.id, m]));
  const initial = JSON.stringify({ items: order.items.map((i) => [i.menu_item_id, i.quantity]), received: order.received_amount });

  const draft = {
    lines: order.items.map((i) => ({ menu_item_id: i.menu_item_id, name: i.name, price: i.price, quantity: i.quantity })),
    received: order.received_amount,
    // 預り金が合計とちょうど同じ会計（プロモードなど）は、商品を変えたら預り金も合わせる
    receivedFollowsTotal: order.received_amount === order.total,
    editingIndex: null,
    editingReceived: false,
    saving: false,
  };

  const total = () => draft.lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
  const isDirty = () =>
    JSON.stringify({ items: draft.lines.map((l) => [l.menu_item_id, l.quantity]), received: draft.received }) !== initial;
  const validationError = () => {
    if (draft.lines.length === 0) return '商品が1つもありません（会計ごとなくす場合は「取消」を使ってください）';
    const ids = draft.lines.map((l) => l.menu_item_id);
    if (new Set(ids).size !== ids.length) return '同じ商品が2行あります。1行にまとめてください';
    if (draft.received < total()) return '預り金が合計より少なくなっています';
    if (draft.received > MAX_RECEIVED) return '預り金が大きすぎます';
    return null;
  };

  const beforeUnload = (e) => {
    if (isDirty()) {
      e.preventDefault();
      e.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', beforeUnload);

  const { body, footer, close } = openDialog({
    title,
    wide: true,
    beforeClose: () => !isDirty() || confirmDialog('保存していない変更があります。破棄して閉じますか？', { okLabel: '破棄して閉じる', danger: true }),
    onClose: () => window.removeEventListener('beforeunload', beforeUnload),
  });

  function priceFor(menuItemId) {
    return originalPrices.has(menuItemId) ? originalPrices.get(menuItemId) : menuById.get(menuItemId)?.price ?? 0;
  }

  function menuOptions(selectedId) {
    return menuItems
      .map((m) => {
        // 品切れの商品は、元の会計にあったときだけ選べる
        const disabled = m.is_soldout && !originalPrices.has(m.id) && m.id !== selectedId;
        return `<option value="${m.id}" ${m.id === selectedId ? 'selected' : ''} ${disabled ? 'disabled' : ''}>
          ${escapeHtml(m.name)}（${yen(priceFor(m.id))}）${m.is_soldout ? ' 品切れ' : ''}</option>`;
      })
      .join('');
  }

  function syncReceived() {
    if (draft.receivedFollowsTotal) draft.received = total();
  }

  function buildLineRow(line, index) {
    const row = document.createElement('div');
    row.className = 'editor-line';
    if (draft.editingIndex === index) {
      row.classList.add('is-editing');
      row.innerHTML = `
        <select class="editor-select" aria-label="商品">${menuOptions(line.menu_item_id)}</select>
        <div class="editor-stepper">
          <button type="button" class="btn qty-btn" data-action="dec" aria-label="1つ減らす">−</button>
          <span class="qty-value">${line.quantity}</span>
          <button type="button" class="btn qty-btn" data-action="inc" aria-label="1つ増やす">＋</button>
        </div>
        <button type="button" class="btn btn-accent editor-small-btn" data-action="ok">OK</button>
      `;
      row.querySelector('select').addEventListener('change', (e) => {
        const id = Number(e.target.value);
        line.menu_item_id = id;
        line.name = menuById.get(id)?.name ?? line.name;
        line.price = priceFor(id);
        syncReceived();
        render();
      });
      row.querySelector('[data-action="dec"]').addEventListener('click', () => {
        line.quantity = Math.max(1, line.quantity - 1);
        syncReceived();
        render();
      });
      row.querySelector('[data-action="inc"]').addEventListener('click', () => {
        line.quantity = Math.min(MAX_QUANTITY, line.quantity + 1);
        syncReceived();
        render();
      });
      row.querySelector('[data-action="ok"]').addEventListener('click', () => {
        draft.editingIndex = null;
        render();
      });
      return row;
    }

    row.innerHTML = `
      <span class="editor-line-name">${escapeHtml(line.name)}</span>
      <span class="editor-line-qty">× ${line.quantity}</span>
      <span class="editor-line-subtotal">${yen(line.price * line.quantity)}</span>
      <button type="button" class="btn editor-small-btn" data-action="edit">変更</button>
      <button type="button" class="btn btn-danger editor-small-btn" data-action="remove">削除</button>
    `;
    row.querySelector('[data-action="edit"]').addEventListener('click', () => {
      draft.editingIndex = index;
      render();
    });
    row.querySelector('[data-action="remove"]').addEventListener('click', () => {
      draft.lines.splice(index, 1);
      draft.editingIndex = null;
      syncReceived();
      render();
    });
    return row;
  }

  function buildReceivedRow() {
    const row = document.createElement('div');
    row.className = 'editor-line editor-received';
    if (draft.editingReceived) {
      row.innerHTML = `
        <span class="editor-line-name">預り金</span>
        <input type="number" class="editor-received-input" inputmode="numeric" min="0" max="${MAX_RECEIVED}" step="1" value="${draft.received}" />
        <button type="button" class="btn editor-small-btn" data-action="exact">ちょうど</button>
        <button type="button" class="btn btn-accent editor-small-btn" data-action="ok">OK</button>
      `;
      const input = row.querySelector('input');
      const commit = () => {
        const value = Number.parseInt(input.value, 10);
        draft.received = Number.isFinite(value) && value >= 0 ? value : 0;
        draft.receivedFollowsTotal = false;
        draft.editingReceived = false;
        render();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') commit();
      });
      row.querySelector('[data-action="ok"]').addEventListener('click', commit);
      row.querySelector('[data-action="exact"]').addEventListener('click', () => {
        draft.receivedFollowsTotal = true;
        draft.editingReceived = false;
        syncReceived();
        render();
      });
      setTimeout(() => input.focus(), 0);
      return row;
    }
    row.innerHTML = `
      <span class="editor-line-name">預り金${draft.receivedFollowsTotal ? '（ちょうど）' : ''}</span>
      <span class="editor-line-subtotal editor-received-value">${yen(draft.received)}</span>
      <button type="button" class="btn editor-small-btn" data-action="edit">変更</button>
    `;
    row.querySelector('[data-action="edit"]').addEventListener('click', () => {
      draft.editingReceived = true;
      render();
    });
    return row;
  }

  function render() {
    body.innerHTML = '';
    if (note) {
      const noteEl = document.createElement('p');
      noteEl.className = 'editor-note';
      noteEl.textContent = note;
      body.appendChild(noteEl);
    }

    const itemsHeading = document.createElement('h3');
    itemsHeading.className = 'thread-subheading';
    itemsHeading.textContent = '注文';
    body.appendChild(itemsHeading);

    const lines = document.createElement('div');
    lines.className = 'editor-lines';
    draft.lines.forEach((line, i) => lines.appendChild(buildLineRow(line, i)));
    body.appendChild(lines);

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn editor-add-btn';
    addBtn.textContent = '＋ 商品を追加';
    addBtn.addEventListener('click', () => {
      const used = new Set(draft.lines.map((l) => l.menu_item_id));
      const candidate = menuItems.find((m) => !used.has(m.id) && !m.is_soldout);
      if (!candidate) {
        showToast('追加できる商品がありません');
        return;
      }
      draft.lines.push({ menu_item_id: candidate.id, name: candidate.name, price: priceFor(candidate.id), quantity: 1 });
      draft.editingIndex = draft.lines.length - 1;
      syncReceived();
      render();
    });
    body.appendChild(addBtn);

    const receivedHeading = document.createElement('h3');
    receivedHeading.className = 'thread-subheading';
    receivedHeading.textContent = 'お支払い';
    body.appendChild(receivedHeading);
    body.appendChild(buildReceivedRow());

    const summary = document.createElement('div');
    summary.className = 'editor-summary';
    const error = validationError();
    summary.innerHTML = `
      <div><span>合計</span><strong>${yen(total())}</strong></div>
      <div><span>お釣り</span><strong>${error ? '—' : yen(draft.received - total())}</strong></div>
      ${error ? `<p class="error-message">${escapeHtml(error)}</p>` : ''}
      ${isDirty() ? '<p class="editor-unsaved">● 保存していない変更があります</p>' : ''}
    `;
    body.appendChild(summary);

    footer.innerHTML = `
      <button type="button" class="btn" data-action="close">閉じる</button>
      <button type="button" class="btn btn-accent" data-action="save">保存</button>
    `;
    const saveBtn = footer.querySelector('[data-action="save"]');
    saveBtn.disabled = draft.saving || !isDirty() || error !== null || draft.editingIndex !== null || draft.editingReceived;
    footer.querySelector('[data-action="close"]').addEventListener('click', () => close());
    saveBtn.addEventListener('click', save);
  }

  async function save() {
    draft.saving = true;
    render();
    try {
      await onSave({
        items: draft.lines.map((l) => ({ menu_item_id: l.menu_item_id, quantity: l.quantity })),
        received_amount: draft.received,
      });
      close(true);
      showToast('保存しました', 'info');
    } catch (err) {
      draft.saving = false;
      render();
      showToast(err.message);
    }
  }

  render();
  return { close };
}

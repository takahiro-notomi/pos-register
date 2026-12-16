// kind: 'error'（赤・既定）または 'info'（緑。保存できた などのお知らせ）
export function createToast(elementId = 'globalToast') {
  const el = document.getElementById(elementId);
  let hideTimer = null;
  return function showToast(message, kind = 'error', duration = 3000) {
    if (!el) return;
    el.textContent = message;
    el.classList.toggle('toast-info', kind === 'info');
    el.hidden = false;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      el.hidden = true;
    }, duration);
  };
}

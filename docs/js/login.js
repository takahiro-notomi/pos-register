const form = document.getElementById('loginForm');
const roleSelect = document.getElementById('loginRole');
const loginIdInput = document.getElementById('loginId');
const passwordInput = document.getElementById('loginPassword');
const errorEl = document.getElementById('loginError');
const submitBtn = document.getElementById('loginSubmit');

const DESTINATIONS = { staff: 'register.html', admin: 'admin.html' };

function showError(message) {
  errorEl.textContent = message;
  errorEl.hidden = false;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorEl.hidden = true;
  submitBtn.disabled = true;
  const role = roleSelect.value;
  try {
    const res = await fetch('api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ role, login_id: loginIdInput.value.trim(), password: passwordInput.value }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      showError(body.error || 'ログインに失敗しました');
      passwordInput.value = '';
      passwordInput.focus();
      return;
    }
    window.location.href = DESTINATIONS[body.role] || 'register.html';
  } catch {
    showError('通信に失敗しました');
  } finally {
    submitBtn.disabled = false;
  }
});

import { getDeviceId } from './device.js';

const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

// 通信できなかった（サーバーに届かなかった）ときのエラー。オフライン判定に使う
export class NetworkError extends Error {}

// サーバーが 4xx/5xx を返したときのエラー
export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

let sessionPromise = null;

// ログイン中のロールとCSRFトークンを取得する（ページ内で1回だけ問い合わせる）
export function getSession() {
  if (!sessionPromise) {
    sessionPromise = request('/api/session').catch((err) => {
      sessionPromise = null;
      throw err;
    });
  }
  return sessionPromise;
}

async function request(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}), 'X-Device-Id': getDeviceId() };
  if (MUTATING_METHODS.has(method)) {
    const { csrf_token } = await getSession();
    headers['X-CSRF-Token'] = csrf_token;
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
  }

  let res;
  try {
    res = await fetch(url, { ...options, method, headers, credentials: 'same-origin' });
  } catch {
    throw new NetworkError('通信できませんでした');
  }
  if (res.status === 401) {
    if (!options.noRedirect) window.location.href = '/login';
    throw new ApiError('ログインが必要です', 401);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(body.error || `request failed: ${res.status}`, res.status);
  }
  if (res.status === 204) return null;
  return res.json();
}

function sendJson(url, method, payload, extra = {}) {
  return request(url, { ...extra, method, body: JSON.stringify(payload ?? {}) });
}

export async function logout() {
  try {
    await request('/api/logout', { method: 'POST', body: '{}' });
  } finally {
    window.location.href = '/login';
  }
}

export function ping() {
  return request('/api/ping', { noRedirect: true });
}

export function getMenu() {
  return request('/api/menu');
}

export function getOrders(query) {
  const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
  return request(`/api/orders${qs}`);
}

export function postOrder(payload, { noRedirect = false } = {}) {
  return sendJson('/api/orders', 'POST', payload, { noRedirect });
}

export function updateOrder(id, payload) {
  return sendJson(`/api/orders/${id}`, 'PUT', payload);
}

export function cancelOrder(id, revision) {
  return sendJson(`/api/orders/${id}/cancel`, 'PATCH', revision === undefined ? {} : { revision });
}

export function setBookmark(id, bookmarked) {
  return sendJson(`/api/orders/${id}/bookmark`, 'PATCH', { bookmarked });
}

export function getRevisions(id) {
  return request(`/api/orders/${id}/revisions`);
}

export function getIssues(query = {}) {
  const qs = new URLSearchParams(query).toString();
  return request(`/api/issues${qs ? `?${qs}` : ''}`);
}

export function getIssue(id) {
  return request(`/api/issues/${id}`);
}

export function createIssue(payload) {
  return sendJson('/api/issues', 'POST', payload);
}

export function addIssueComment(id, body) {
  return sendJson(`/api/issues/${id}/comments`, 'POST', { body });
}

export function setIssueStatus(id, status) {
  return sendJson(`/api/issues/${id}`, 'PATCH', { status });
}

export function createMenuItem(payload) {
  return sendJson('/api/admin/menu', 'POST', payload);
}

export function updateMenuItem(id, payload) {
  return sendJson(`/api/admin/menu/${id}`, 'PATCH', payload);
}

export function deleteMenuItem(id) {
  return request(`/api/admin/menu/${id}`, { method: 'DELETE', body: '{}' });
}

export function getSales(from, to) {
  return request(`/api/admin/sales?${new URLSearchParams({ from, to })}`);
}

export function salesExportUrl(from, to) {
  return `/api/admin/sales/export.csv?${new URLSearchParams({ from, to })}`;
}

export function changeOwnPassword(payload) {
  return sendJson('/api/account/password', 'PUT', payload);
}

export function getUsers() {
  return request('/api/admin/users');
}

export function createUser(payload) {
  return sendJson('/api/admin/users', 'POST', payload);
}

export function updateUser(id, payload) {
  return sendJson(`/api/admin/users/${id}`, 'PATCH', payload);
}

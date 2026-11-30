let csrfToken = '';

export function setApiCsrfToken(token: string) {
  csrfToken = token;
}

export function apiFetch(input: RequestInfo | URL, init: RequestInit = {}) {
  const method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers);

  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) {
    headers.set('X-CSRF-Token', csrfToken);
  }

  return fetch(input, {
    ...init,
    headers,
    credentials: 'same-origin'
  });
}

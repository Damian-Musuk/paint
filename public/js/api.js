// Thin wrapper over the site's API. Every call throws an Error with the server's message.

async function call(method, path, body) {
  const opts = { method, headers: {}, credentials: 'same-origin' };
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new Error('Could not reach the site. Check your connection.');
  }
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : null;
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.needs = data?.needs;
    throw err;
  }
  return data;
}

export const api = {
  // Returns the profile, null when logged out, or undefined when there is no API
  // (the site opened from a plain file server), so the page can run on its own.
  async me() {
    try {
      const res = await fetch('/api/me', { credentials: 'same-origin' });
      if (!(res.headers.get('content-type') || '').includes('json')) return undefined;
      return (await res.json()).profile;
    } catch {
      return undefined;
    }
  },
  createProfile: (email, displayName) => call('POST', '/api/profiles', { email, displayName }),
  forgotNumber: (email) => call('POST', '/api/number/forgot', { email }),
  loginNumber: (number, remember) => call('POST', '/api/login/number', { number, remember }),
  emailLink: (email) => call('POST', '/api/login/email', { email }),
  emailLinkToMe: () => call('POST', '/api/login/email/me'),
  verifyLink: (token) => call('POST', '/api/login/verify', { token }),
  logout: () => call('POST', '/api/logout'),
  updateMe: (fields) => call('PATCH', '/api/me', fields),
  pictures: () => call('GET', '/api/pictures').then((d) => d.pictures),
  uploadPicture: (form) => call('POST', '/api/pictures', form).then((d) => d.picture),
  updatePicture: (id, fields) => call('PATCH', `/api/pictures/${id}`, fields).then((d) => d.picture),
  putCanvas: (id, form) => call('PUT', `/api/pictures/${id}/canvas`, form).then((d) => d.picture),
  deletePicture: (id) => call('DELETE', `/api/pictures/${id}`),
  photos: (id) => call('GET', `/api/pictures/${id}/photos`).then((d) => d.photos),
  addPhoto: (id, form) => call('POST', `/api/pictures/${id}/photos`, form).then((d) => d.photo),
  deletePhoto: (id) => call('DELETE', `/api/photos/${id}`),
};

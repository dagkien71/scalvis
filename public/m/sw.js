const CACHE_NAME = 'scalvis-mobile-v28';
const SHELL = ['/m', '/m/manifest.json', '/icons/icon-256.png', '/icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.url.includes('/api/')) return;
  event.respondWith(
    fetch(req).then((res) => {
      if (res && res.ok) {
        const clone = res.clone();
        caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match(req))
  );
});

self.addEventListener('push', (event) => {
  let data = { title: 'SCALVIS', body: 'Bạn có thông báo mới.', tag: 'scalvis-push', url: '/m' };
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') data = { ...data, ...parsed };
    }
  } catch {
    try {
      const txt = event.data?.text?.();
      if (txt) data.body = txt;
    } catch { }
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'SCALVIS', {
      body: data.body || '',
      icon: '/icons/icon-256.png',
      badge: '/icons/icon-256.png',
      tag: data.tag || 'scalvis-push',
      renotify: true,
      data: { url: data.url || '/m', kind: data.kind || 'general' }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification?.data && event.notification.data.url) || '/m';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url && client.url.includes('/m')) {
          try { client.postMessage({ type: 'scalvis_nav', url: targetUrl }); } catch { }
          if ('focus' in client) return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});

const chatPath = '/tools/messages/';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let payload;
  try { payload = event.data?.json(); } catch { return; }
  if (payload?.kind !== 'chat') return;
  event.waitUntil(Promise.all([
    self.registration.showNotification('WebGFA', {
      body: 'You have new messages.',
      icon: '/favicon.ico',
      tag: 'webgfa-chat',
      renotify: true,
    }),
    self.clients.matchAll({ type: 'window' }).then(tabs => {
      for (const tab of tabs) tab.postMessage({ type: 'CHAT_ACTIVITY' });
    }),
  ]));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window' });
    const chat = tabs.find(tab => new URL(tab.url).pathname.replace(/\/$/, '') === '/tools/messages');
    if (chat) await chat.focus();
    else await self.clients.openWindow(chatPath);
  })());
});

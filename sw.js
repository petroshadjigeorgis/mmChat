// mmChat service worker: shows a notification even when the chat is closed
self.addEventListener('push', e => e.waitUntil((async () => {
  const m = e.data.json(), tag = 'mm:' + m.room + (m.private ? ':' + m.from : '');
  if (m.deleted) {
    // a push has to show something: swap the deleted text, or quietly put back what was there
    const [shown] = await self.registration.getNotifications({ tag });
    if (shown) {
      const hit = shown.data.n === m.n;
      await self.registration.showNotification(shown.title, {
        body: hit ? 'Το μήνυμα διαγράφηκε' : shown.body, tag, silent: true, icon: '/icon.png', data: shown.data
      });
    } else {
      await self.registration.showNotification('mmChat', { tag, silent: true, icon: '/icon.png', data: { room: m.room } });
      (await self.registration.getNotifications({ tag })).forEach(n => n.close());
    }
    return;
  }
  const open = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  const watching = open.some(c => c.focused && new URL(c.url).searchParams.get('room') === m.room);
  await self.registration.showNotification((m.private ? '🔒 ' : '') + m.name + ' · ' + m.room, {
    body: m.text, tag, renotify: !watching, silent: watching, icon: '/icon.png', data: { n: m.n, room: m.room, name: m.to, dm: m.private ? m.from : 0 }
  });
  // already reading this room: remove it again (some browsers require every push to show something)
  if (watching) (await self.registration.getNotifications({ tag })).forEach(n => n.close());
})()));

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const { room, name, dm } = e.notification.data;
  e.waitUntil((async () => {
    const open = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const same = open.find(c => new URL(c.url).searchParams.get('room') === room);
    if (!same) return clients.openWindow('/?' + new URLSearchParams({ room, name, dm }));
    same.postMessage({ room, dm });
    return same.focus();
  })());
});

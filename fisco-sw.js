// Notifiche di Cassa per i dispositivi senza le notifiche «dichiarative» di Apple (Android, computer, iOS meno recenti).
// Non intercetta pagine e non tiene copie: fa solo le notifiche.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => {
  let d = {}; try { d = e.data.json(); } catch (x) {}
  const n = d.notification || {};
  e.waitUntil(self.registration.showNotification(n.title || "Cassa", { body: n.body || "", icon: "fisco-icon-192.png", badge: "fisco-icon-192.png", data: { url: n.navigate || self.registration.scope }, tag: "cassa", renotify: true }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data || {}).url || self.registration.scope;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async finestre => {
    const f = finestre[0];
    if (f) { await f.focus(); return; }
    return self.clients.openWindow(url);
  }));
});

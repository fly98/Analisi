// Notifiche di InChat per i dispositivi senza le notifiche «dichiarative» di Apple (Android, computer, iOS meno recenti).
// Non intercetta pagine e non tiene copie: fa solo le notifiche.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => {
  let d = {}; try { d = e.data.json(); } catch (x) {}
  const n = d.notification || {};
  const lavori = [self.registration.showNotification(n.title || "InChat", { body: n.body || "", icon: "icons-inchat/icon-192.png", badge: "icons-inchat/icon-192.png", data: { url: n.navigate || "chati1.html" }, tag: n.navigate || "inchat", renotify: true })];
  if (d.app_badge !== undefined && self.navigator.setAppBadge) lavori.push((d.app_badge ? self.navigator.setAppBadge(d.app_badge) : self.navigator.clearAppBadge()).catch(() => {}));
  e.waitUntil(Promise.all(lavori));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL((e.notification.data || {}).url || "chati1.html", self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async finestre => {
    const f = finestre.find(w => w.url.includes("chati1.html"));
    if (f) { await f.focus(); return f.navigate ? f.navigate(url).catch(() => self.clients.openWindow(url)) : undefined; }
    return self.clients.openWindow(url);
  }));
});

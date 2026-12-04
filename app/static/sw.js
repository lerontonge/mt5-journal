// Journal service worker: only shows notifications and opens the Journal when one is tapped. It caches nothing.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if ("focus" in client) { client.postMessage({ type: "open-notifications" }); return client.focus(); }
    }
    return self.clients.openWindow("/#overview");
  })());
});

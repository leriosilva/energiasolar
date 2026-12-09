// sw.js — service worker do app "Energia L&S" (notificações push e abertura rápida do /app).
// Só cuida da página /app e dos ícones; o resto da plataforma passa direto pela rede.
const CACHE = "energia-ls-app-v1";
const ARQUIVOS = ["/app", "/icone-192.png", "/apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARQUIVOS)).catch(() => null).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith("energia-ls-app-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  // página do app: rede primeiro (dados sempre atuais); sem internet, abre a última versão guardada
  if (url.pathname === "/app" || url.pathname === "/app.html") {
    e.respondWith(fetch(e.request).then((r) => {
      if (r.ok && !r.redirected) { const cp = r.clone(); caches.open(CACHE).then((c) => c.put("/app", cp)); }
      return r;
    }).catch(() => caches.match("/app")));
    return;
  }
  if (/^\/(icone-\d+|apple-touch-icon)\.png$/.test(url.pathname)) {
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)));
  }
});

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { titulo: "Energia L&S", corpo: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.titulo || "Energia L&S", {
    body: d.corpo || "",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    icon: "/icone-192.png",
    badge: "/icone-192.png",
    data: { url: d.url || "/app" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const destino = new URL((e.notification.data && e.notification.data.url) || "/app", location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((lista) => {
    for (const c of lista) {
      if (new URL(c.url).pathname.startsWith("/app")) { c.navigate(destino).catch(() => null); return c.focus(); }
    }
    return self.clients.openWindow(destino);
  }));
});

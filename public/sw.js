// Cache the two signed-out HTML shells (including their CSP headers) and their exact build assets.
// Authenticated calls, RSC payloads and cross-origin requests bypass this worker.
const prefix = "aether-shell-";
const version = new URL(self.location.href).searchParams.get("v");
const name = prefix + version;
const pages = ["/", "/messenger"];
const icons = ["/aether-192.png", "/aether-512.png", "/manifest.webmanifest"];

async function install() {
  const cache = await caches.open(name);
  const assets = new Set(icons);
  for (const path of pages) {
    const response = await fetch(path, {
      cache: "reload",
      credentials: "omit",
    });
    if (
      !response.ok ||
      response.redirected ||
      !response.headers.get("content-type")?.includes("text/html")
    )
      throw Error("Missing app shell");
    const html = await response.clone().text();
    for (const match of html.matchAll(
      /(?:src|href)="(\/_next\/static\/[^"]+)"/g,
    )) {
      assets.add(match[1].replaceAll("&amp;", "&"));
    }
    await cache.put(path, response);
  }
  if (assets.size === icons.length) throw Error("Missing static assets");
  await cache.addAll(
    [...assets].map(
      (path) => new Request(path, { cache: "reload", credentials: "omit" }),
    ),
  );
}
self.addEventListener("install", (event) => event.waitUntil(install()));
self.addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith(prefix) && k !== name)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  ),
);
self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (
    req.method !== "GET" ||
    url.origin !== self.location.origin ||
    req.headers.has("RSC")
  )
    return;
  if (req.mode === "navigate" && pages.includes(url.pathname)) {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          if (res.status < 500) return res;
        } catch {
          /* Offline */
        }
        return (
          (await (
            await caches.open(name)
          ).match(url.pathname, { ignoreVary: true })) || Response.error()
        );
      })(),
    );
  } else if (
    url.pathname.startsWith("/_next/static/") ||
    icons.includes(url.pathname)
  ) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(name);
        return (await cache.match(req, { ignoreVary: true })) || fetch(req);
      })(),
    );
  }
});

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Read only session metadata. Never decrypt a chat message in this worker.
function activePush(device, eventId) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("aether-device");
    open.onupgradeneeded = () => open.transaction.abort();
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("meta", "readwrite");
      const meta = tx.objectStore("meta");
      const request = meta.get("active");
      let accepted = false;
      request.onsuccess = () => {
        const identity = request.result;
        const push = identity?.push;
        if (!push || push.id !== device || push.expires <= Date.now()) return;
        if (eventId) {
          if (push.seen.includes(eventId)) return;
          push.seen = [...push.seen.slice(-63), eventId];
          meta.put(identity, "active");
        }
        accepted = true;
      };
      tx.oncomplete = () => resolve(accepted);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  }).catch(() => false);
}

self.addEventListener("push", (event) => {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    return;
  }
  if (
    !payload ||
    ![payload.device, payload.event, payload.room].every(
      (value) => typeof value === "string" && uuid.test(value),
    )
  )
    return;
  const { device, room } = payload;
  event.waitUntil(
    (async () => {
      if (!(await activePush(device, payload.event))) return;
      await self.registration.showNotification("Aether", {
        body: "Новое сообщение",
        icon: "/aether-192.png",
        tag: "aether-" + room,
        data: { device, room },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { room, device } = event.notification.data ?? {};
  if (!uuid.test(room) || !uuid.test(device)) return;
  event.waitUntil(
    (async () => {
      if (!(await activePush(device))) return;
      const windows = await self.clients.matchAll({ type: "window" });
      const tab = windows.find((client) =>
        ["/", "/messenger"].includes(new URL(client.url).pathname),
      );
      if (tab) {
        tab.postMessage({ kind: "aether-open", room });
        await tab.focus().catch(() => {});
      } else {
        // A fragment survives offline navigation without appearing in HTTP logs.
        await self.clients.openWindow("/messenger#chat=" + room);
      }
    })(),
  );
});

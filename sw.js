// Кеширует оболочку приложения, чтобы тренажёр открывался без интернета.
// При изменении любого файла приложения увеличьте номер версии.
const VERSION = 'soz-v14';
const ASSETS = [
  './',
  './styles.css',
  './parser.js',
  './grammar.js',
  './drills.js',
  './units.js',
  './data/phrases.json',
  './data/drill-words.json',
  './data/word-topics.json',
  './data/base.json',
  './data/stories.txt',
  './data/base-sents.txt',
  './data/konspekt-pdf.txt',
  './data/sentences-fixes.json',
  './data/examples.json',
  './data/sentences-meta.json',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload' — мимо HTTP-кэша браузера, иначе новая версия может сохранить старые файлы
  const fresh = ASSETS.map((u) => new Request(u, { cache: 'reload' }));
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(fresh)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // Google Docs и прочие внешние запросы идут напрямую в сеть
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(req, copy));
      }
      return res;
    }).catch(() => caches.match('./')))
  );
});

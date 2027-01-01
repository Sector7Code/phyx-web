// phyX: entschlüsselt die Web-App auf dem Gerät und hält sie offline bereit. Vorlage für scripts/lock-web.mjs.
const KEY_ID = '938dd9aec87a28d0'
const CACHE = 'phyx-4e87aa568f4d'
const VOICE = 'phyxvoice-v1' // Vorlese-MP3s: bei Bedarf geladen, bleiben über App-Versionen hinweg erhalten
const ROOT = new URL(self.registration.scope).pathname
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json', wasm: 'application/wasm', mp3: 'audio/mpeg', webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', svg: 'image/svg+xml', woff2: 'font/woff2', ttf: 'font/ttf', txt: 'text/plain; charset=utf-8' }
const PUBLIC = (f) => f === 'favicon.png' || f === 'manifest.webmanifest' || f === 'sw.js' || f === 'qr.js' || f === 'robots.txt' || f.startsWith('icons/') || f.startsWith('x/')
const IMMUTABLE = (f) => f.startsWith('assets/')

let keys = null
async function getKeys() {
  if (keys) return keys
  return new Promise((resolve) => {
    const r = indexedDB.open('phyx-lock', 1)
    r.onupgradeneeded = () => r.result.createObjectStore('keys')
    r.onerror = () => resolve(null)
    r.onsuccess = () => {
      const g = r.result.transaction('keys').objectStore('keys').get(KEY_ID)
      g.onsuccess = () => { keys = g.result || null; r.result.close(); resolve(keys) }
      g.onerror = () => { r.result.close(); resolve(null) }
    }
  })
}
const enc = new TextEncoder()
async function load(k, f, opts) {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k.name, enc.encode(f)))
  const n = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40)
  const res = await fetch(ROOT + 'x/' + n.slice(0, 2) + '/' + n.slice(2) + '.bin', opts)
  if (!res.ok) return new Response('', { status: res.status })
  const buf = await res.arrayBuffer()
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12), additionalData: enc.encode(f) }, k.aes, buf.slice(12))
  let body = plain.slice(1)
  if (new Uint8Array(plain)[0] === 1) body = await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
  return new Response(body, { headers: { 'Content-Type': TYPES[f.split('.').pop()] || 'application/octet-stream', 'Content-Length': String(body.byteLength) } })
}

// wackliges Netz: ein einzelner fehlgeschlagener Abruf soll nicht alles abbrechen
async function retry(fn, f) {
  for (let n = 0; ; n++) {
    try {
      const res = await fn()
      if (res.ok) return res
      throw new Error(f + ': ' + res.status)
    } catch (e) { if (n >= 4) throw e }
    await new Promise((r) => setTimeout(r, 500 * 2 ** n))
  }
}

let filling = null
function precache(k) {
  filling ||= (async () => {
    const cache = await caches.open(CACHE)
    if (await cache.match('@done')) return
    const list = await retry(() => load(k, '@files.json', { cache: 'no-cache' }), 'Dateiliste')
    const files = await list.json()
    const old = (await caches.keys()).filter((c) => c !== CACHE && c.startsWith('phyx-'))
    let i = 0
    const worker = async () => {
      while (i < files.length) {
        const f = files[i++]
        if (await cache.match(f)) continue
        let hit = null
        if (IMMUTABLE(f)) for (const o of old) if ((hit = await (await caches.open(o)).match(f))) break
        const res = hit || await retry(() => load(k, f, { cache: 'no-cache' }), f)
        await cache.put(f, res)
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    await cache.put('@done', new Response('ok'))
  })().catch((e) => { filling = null; throw e })
  return filling
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const k = await getKeys()
    // Update: erst die ganze neue Version laden, bis dahin läuft die alte weiter. Beim ersten Mal sofort starten.
    if (k && (await caches.keys()).some((c) => c !== CACHE && c.startsWith('phyx-'))) await precache(k)
    await self.skipWaiting()
  })())
})
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const c of await caches.keys()) if (c !== CACHE && c.startsWith('phyx-')) await caches.delete(c)
    await self.clients.claim()
  })())
})

// Audio fragt oft nur Teilbereiche an (Range) – Safari spielt sonst aus dem Speicher nichts ab
async function ranged(request, response) {
  const m = /bytes=(\d*)-(\d*)/.exec(request.headers.get('range') || '')
  if (!m || !response.ok) return response
  const buf = await response.arrayBuffer()
  const start = m[1] ? +m[1] : Math.max(0, buf.byteLength - +m[2])
  const end = m[1] && m[2] ? Math.min(+m[2], buf.byteLength - 1) : buf.byteLength - 1
  return new Response(buf.slice(start, end + 1), { status: 206, headers: { 'Content-Type': response.headers.get('Content-Type') || 'audio/mpeg', 'Content-Range': 'bytes ' + start + '-' + end + '/' + buf.byteLength, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' } })
}

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== location.origin || !url.pathname.startsWith(ROOT)) return
  const nav = req.mode === 'navigate'
  const f = nav ? 'index.html' : decodeURIComponent(url.pathname.slice(ROOT.length))
  if (!nav && PUBLIC(f)) return
  event.respondWith((async () => {
    const k = await getKeys()
    if (!k) return fetch(req) // noch kein Token → Token-Seite
    const isVoice = /^(tts|zh)\/[^/]+\.mp3$/.test(f)
    const cache = await caches.open(isVoice ? VOICE : CACHE)
    const id = isVoice ? url.pathname : f
    let res = await cache.match(id)
    if (!res) {
      res = await load(k, f)
      if (res.ok) await cache.put(id, res.clone())
    }
    return req.headers.has('range') ? ranged(req, res) : res
  })())
  if (nav) event.waitUntil(getKeys().then((k) => k && precache(k)).catch(() => {})) // Rest im Hintergrund für offline
})

// Twitch VOD Unmute — Service Worker (MV3)
// Rôle unique : réinjecter les content-scripts quand le manifest les rate
// (onglet déjà ouvert lors de l'install, navigation SPA, course document_start).
// Idempotent grâce aux gardes __TVU_BRIDGE_READY__ / __TVU_HOOKED__.
// Tout le reste (restauration, téléchargements) vit côté page/worker.

const TWITCH_RE = /^https:\/\/(.+\.)?twitch\.tv\//;
const AUDIO_PROXY_RE = /^https:\/\/[a-z0-9.-]+\.(?:cloudfront\.net|akamaized\.net|ttvnw\.net|twitchcdn\.net)\/[^?#]*\/audio_only\/[^/?#]+\.ts(?:[?#].*)?$/i;

function bytesToBase64(u8) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(s);
}

// Proxy de téléchargement des originaux `audio_only` : le CDN Twitch répond
// 403 à ces fichiers quand la requête porte l'en-tête Origin du player, mais
// 200 depuis le service worker de l'extension (sans Origin). On récupère donc
// l'audio original ici pour le splicing cross-qualité côté worker du player.
async function fetchAudioForProxy(urls) {
  for (const url of urls) {
    if (typeof url !== 'string' || !AUDIO_PROXY_RE.test(url)) continue;
    try {
      const r = await fetch(url, { method: 'GET', credentials: 'omit', cache: 'no-store' });
      if (r.ok) {
        const buf = new Uint8Array(await r.arrayBuffer());
        return { ok: true, status: r.status, b64: bytesToBase64(buf) };
      }
      if (r.status !== 403 && r.status !== 404 && r.status !== 410) {
        return { ok: false, status: r.status };
      }
    } catch {}
  }
  return { ok: false, status: 403 };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'TVU_AUDIO_FETCH') return;
  fetchAudioForProxy(Array.isArray(msg.urls) ? msg.urls.slice(0, 2) : [])
    .then(sendResponse)
    .catch(() => sendResponse({ ok: false, status: 0 }));
  return true;
});

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete') return;
  const url = tab?.url || '';
  if (!TWITCH_RE.test(url)) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['src/bridge.js']
    });
  } catch {}
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['src/injected.js'],
      world: 'MAIN'
    });
  } catch {}
});

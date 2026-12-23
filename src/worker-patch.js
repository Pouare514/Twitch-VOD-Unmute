/* Twitch VOD Unmute — patch worker IVS (portée worker, pas de DOM).
 * Injecté EN PREMIER dans le worker Amazon IVS via importScripts() préfixé
 * (même technique que TwitchNoSub/vaft : sous-classe window.Worker côté MAIN,
 * XHR synchrone du source, nouveau Blob).
 * Ne traite que le HLS : playlists .m3u8 (master-safe) + segments .ts/.mp4
 * (original, puis -unmuted / audio_only splicé, puis filet -muted).
 * Stats renvoyées au thread principal via BroadcastChannel (best-effort).
 */
(function () {
  if (self.__TVU_WPATCHED__) return;
  self.__TVU_WPATCHED__ = true;

  var wid = 'w' + Math.random().toString(36).slice(2);
  var totals = {
    playlists: 0, restored: 0, fallbacks: 0, splices: 0, seenM3u8: 0, seenTs: 0,
    lastUrl: '', ext: 'ts', init: null
  };
  // Carte des plages mutées : ranges [{s,e,a,b}] (secondes + index),
  // failed {idx:1} (segments dont l'original est purgé → fallback muted),
  // segByUrl {absUrl: idx}, base (dossier variant), total (durée VOD).
  var ranges = [];
  var failed = {};
  var segByUrl = {};
  var variantBase = '';
  var vodTotal = 0;
  var bc = null;
  try { bc = new BroadcastChannel('tvu-w'); } catch (e) { bc = null; }
  var audioPending = {}, audioSeq = 0;
  function b64ToBytes(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var out = new Uint8Array(len);
    for (var i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  if (bc) {
    bc.onmessage = function (ev) {
      var d = ev && ev.data;
      if (!d || d.type !== 'TVU_AUDIO_FETCH_RES' || !d.id) return;
      var p = audioPending[d.id];
      if (!p) return;
      delete audioPending[d.id];
      clearTimeout(p.timer);
      if (d.ok && d.b64) {
        try { p.resolve(b64ToBytes(d.b64)); } catch (e) { p.resolve(null); }
      } else {
        p.resolve(null);
      }
    };
  }
  // Demande l'original audio_only au service worker de l'extension (fetch sans
  // Origin) via MAIN → bridge → background. Null si indisponible/timeout.
  function requestAudioFromExtension(urls) {
    if (!bc || !urls || !urls.length) return Promise.resolve(null);
    var id = wid + ':' + (++audioSeq);
    return new Promise(function (resolve) {
      var timer = setTimeout(function () {
        if (audioPending[id]) {
          delete audioPending[id];
          resolve(null);
        }
      }, 5000);
      audioPending[id] = { resolve: resolve, timer: timer };
      try {
        bc.postMessage({ type: 'TVU_AUDIO_FETCH_REQ', id: id, urls: urls.slice(0, 2) });
      } catch (e) {
        clearTimeout(timer);
        delete audioPending[id];
        resolve(null);
      }
    });
  }
  function beacon() {
    try {
      if (bc) {
        bc.postMessage({
          type: 'TVU_WSTATS', id: wid, stats: totals,
          ranges: ranges, failed: failed, base: variantBase, total: vodTotal,
          ext: totals.ext, init: totals.init
        });
      }
    } catch (e) {}
  }

  var SEG_EXT_RE = /\.(ts|mp4)(?=[?#]|$)/i;
  var SEG_MARK_RE = /-(?:muted|unmuted)\.(?:ts|mp4)(?=[?#\r\n]|$)/i;
  function hasSegMark(t) { return SEG_MARK_RE.test(t || ''); }
  function stripSegMark(t) { return t.replace(/-(?:muted|unmuted)(?=\.(?:ts|mp4)(?=[?#\r\n]|$))/gi, ''); }
  function isM3U8(u) { return typeof u === 'string' && u.indexOf('.m3u8') !== -1; }
  function isSeg(u) {
    return typeof u === 'string' && u.indexOf('.m3u8') === -1 && SEG_EXT_RE.test(u);
  }
  function noteExt(u) {
    if (/\.mp4(?=[?#]|$)/i.test(u)) totals.ext = 'mp4';
    else if (/\.ts(?=[?#]|$)/i.test(u)) totals.ext = 'ts';
  }
  function segmentVariants(u) {
    if (!u) return [];
    var m = /^([^?#]+)([?#].*)?$/.exec(u);
    if (!m) return [u];
    var path = m[1], tail = m[2] || '';
    var em = SEG_EXT_RE.exec(path);
    if (!em) return [u];
    var root = path.slice(0, em.index).replace(/-muted$/, '').replace(/-unmuted$/, '');
    var ext = em[0];
    return [
      root + ext + tail,
      root + '-unmuted' + ext + tail,
      root + '-muted' + ext + tail
    ];
  }
  function bodily(resp, text, status) {
    var h = {};
    try {
      var nh = new Headers(resp.headers);
      nh.delete('content-length');
      h = nh;
    } catch (e) {}
    return new Response(text, {
      status: status || resp.status,
      statusText: resp.statusText,
      headers: h
    });
  }
  // ---------- Splicing audio d'un segment TS (repli cross-qualité) ----------
  // Twitch supprime souvent les originaux des qualités vidéo mais garde
  // plus longtemps ceux de `audio_only` (~200 Ko). On récupère l'audio
  // original et on remplace la piste muette du segment vidéo (mêmes PID/PTS
  // chez Twitch ; on aligne quand même les PTS et on réécrit le PID si besoin).
  function tsPayloadStart(buf, off) {
    var afc = (buf[off + 3] >> 4) & 3;
    if (afc === 2) return -1;
    var pos = off + 4;
    if (afc === 3) pos += 1 + buf[pos];
    return pos < off + 188 ? pos : -1;
  }
  function tsParsePts(buf, i) {
    return (buf[i] & 0x0E) * 536870912 + buf[i + 1] * 4194304 +
      (buf[i + 2] & 0xFE) * 16384 + buf[i + 3] * 128 + ((buf[i + 4] & 0xFE) >> 1);
  }
  function tsWritePts(buf, i, pts) {
    var p = ((pts % 8589934592) + 8589934592) % 8589934592;
    buf[i] = (buf[i] & 0xF0) | ((Math.floor(p / 1073741824) & 7) << 1) | 1;
    buf[i + 1] = Math.floor(p / 4194304) & 255;
    buf[i + 2] = ((Math.floor(p / 32768) & 127) << 1) | 1;
    buf[i + 3] = Math.floor(p / 128) & 255;
    buf[i + 4] = ((p % 128) << 1) | 1;
  }
  function tsPesInfo(buf, off) {
    if (!(buf[off + 1] & 0x40)) return null;
    var pos = tsPayloadStart(buf, off);
    if (pos < 0 || pos + 9 > off + 188) return null;
    if (buf[pos] !== 0 || buf[pos + 1] !== 0 || buf[pos + 2] !== 1) return null;
    var flags = buf[pos + 7];
    var pd = (flags >> 6) & 3;
    var pts = null, dts = null;
    if (pd === 2 || pd === 3) pts = tsParsePts(buf, pos + 9);
    if (pd === 3 && pos + 18 <= off + 188) dts = tsParsePts(buf, pos + 14);
    return { streamId: buf[pos + 3], pts: pts, dts: dts, pd: pd, ptsPos: pos + 9, dtsPos: pos + 14 };
  }
  function tsFindAudioPid(buf) {
    if (!buf || buf.length < 188 || buf[0] !== 0x47) return -1;
    for (var off = 0; off + 188 <= buf.length; off += 188) {
      if (buf[off] !== 0x47) return -1;
      if (!(buf[off + 1] & 0x40)) continue;
      var pid = ((buf[off + 1] & 0x1F) << 8) | buf[off + 2];
      var afc = (buf[off + 3] >> 4) & 3;
      if (afc === 2) continue;
      var pos = off + 4;
      if (afc === 3) pos += 1 + buf[pos];
      if (pos + 9 > off + 188) continue;
      if (buf[pos] === 0 && buf[pos + 1] === 0 && buf[pos + 2] === 1) {
        var sid = buf[pos + 3];
        if (sid >= 0xC0 && sid <= 0xDF) return pid;
      }
    }
    return -1;
  }
  function tsSpliceAudio(muted, orig) {
    try {
      if (!muted || !orig) return null;
      var audioPid = tsFindAudioPid(muted);
      var origPid = tsFindAudioPid(orig);
      if (audioPid < 0 || origPid < 0) return null;
      var mutedFirstPts = null;
      for (var off = 0; off + 188 <= muted.length; off += 188) {
        var pid = ((muted[off + 1] & 0x1F) << 8) | muted[off + 2];
        if (pid !== audioPid) continue;
        var pi = tsPesInfo(muted, off);
        if (pi && pi.pts != null) { mutedFirstPts = pi.pts; break; }
      }
      if (mutedFirstPts == null) return null;
      var units = [], cur = null, origFirstPts = null;
      for (var o = 0; o + 188 <= orig.length; o += 188) {
        if (orig[o] !== 0x47) return null;
        var opid = ((orig[o + 1] & 0x1F) << 8) | orig[o + 2];
        if (opid !== origPid) continue;
        var opi = tsPesInfo(orig, o);
        if ((orig[o + 1] & 0x40) && opi && opi.pts != null) {
          cur = { pts: opi.pts, pkts: [] };
          units.push(cur);
          if (origFirstPts == null) origFirstPts = opi.pts;
        }
        if (!cur) continue;
        cur.pkts.push(orig.slice(o, o + 188));
      }
      if (!units.length || origFirstPts == null) return null;
      var delta = mutedFirstPts - origFirstPts;
      delta = ((delta % 8589934592) + 8589934592) % 8589934592;
      if (delta > 4294967295) delta -= 8589934592;
      if (delta !== 0) {
        for (var ui = 0; ui < units.length; ui++) {
          units[ui].pts += delta;
          for (var up = 0; up < units[ui].pkts.length; up++) {
            var pkt = units[ui].pkts[up];
            var inf = tsPesInfo(pkt, 0);
            if (inf && inf.pts != null) {
              tsWritePts(pkt, inf.ptsPos, inf.pts + delta);
              if (inf.pd === 3 && inf.dts != null) tsWritePts(pkt, inf.dtsPos, inf.dts + delta);
            }
          }
        }
      }
      if (origPid !== audioPid) {
        for (var ri = 0; ri < units.length; ri++)
          for (var rp = 0; rp < units[ri].pkts.length; rp++) {
            var p2 = units[ri].pkts[rp];
            p2[1] = (p2[1] & 0xE0) | ((audioPid >> 8) & 0x1F);
            p2[2] = audioPid & 0xFF;
          }
      }
      var kept = [];
      for (var m = 0; m + 188 <= muted.length; m += 188) {
        if (muted[m] !== 0x47) return null;
        var mpid = ((muted[m + 1] & 0x1F) << 8) | muted[m + 2];
        if (mpid === audioPid) continue;
        var mpi = tsPesInfo(muted, m);
        kept.push({ off: m, pts: mpi ? mpi.pts : null });
      }
      var MOD = 8589934592, HALF = 4294967296;
      function norm(p) {
        var d = (p - mutedFirstPts) % MOD;
        if (d < 0) d += MOD;
        if (d > HALF) d -= MOD;
        return d;
      }
      for (var n = 0; n < units.length; n++) units[n].npts = norm(units[n].pts);
      for (var k = 0; k < kept.length; k++) kept[k].npts = kept[k].pts == null ? null : norm(kept[k].pts);
      var total = kept.length;
      for (var c = 0; c < units.length; c++) total += units[c].pkts.length;
      var out = new Uint8Array(total * 188);
      var pos = 0, ai = 0;
      function emitUnit(u) {
        for (var z = 0; z < u.pkts.length; z++) {
          out.set(u.pkts[z], pos);
          pos += 188;
        }
      }
      for (var kj = 0; kj < kept.length; kj++) {
        var kp = kept[kj];
        if (kp.npts != null) {
          while (ai < units.length && units[ai].npts < kp.npts) emitUnit(units[ai++]);
        }
        out.set(muted.subarray(kp.off, kp.off + 188), pos);
        pos += 188;
      }
      while (ai < units.length) emitUnit(units[ai++]);
      return out;
    } catch (e) {
      return null;
    }
  }

  // Sources audio d'autres qualités (audio_only) pour un segment vidéo .ts.
  function audioSourceUrls(plain) {
    var urls = [];
    try {
      if (!/\.ts(?=[?#]|$)/i.test(plain)) return urls;
      var m = /^([^?#]*\/)([^/]+)\/([^/?#]+\.ts)([?#].*)?$/.exec(plain);
      if (!m) return urls;
      var root = m[1], quality = m[2], name = m[3], tail = m[4] || '';
      if (quality === 'audio_only') return urls;
      urls.push(root + 'audio_only/' + name + tail);
      urls.push(root + 'audio_only/' + name.replace(/\.ts$/, '-unmuted.ts') + tail);
    } catch (e) {}
    return urls;
  }

  var misses = {}, missCount = 0;
  function cachedMiss(u) { return !!misses[u]; }
  function markMiss(u) {
    if (!u || misses[u]) return;
    misses[u] = 1;
    if (++missCount > 6000) { misses = {}; missCount = 0; }
  }
  function isMissStatus(s) { return s === 403 || s === 404 || s === 410; }
  function cancelResp(r) {
    try {
      if (r && r.body && !r.bodyUsed) {
        var p = r.body.cancel();
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
  }
  function markFailedUrl(u) {
    var fi = segByUrl[u];
    if (fi === undefined) {
      try { fi = segByUrl[u.split('?')[0].split('#')[0]]; } catch (e) {}
    }
    if (fi !== undefined) failed[fi] = 1;
  }
  function responseWithBytes(bytes, ref) {
    var h = {};
    try {
      var nh = new Headers(ref.headers);
      nh.delete('content-length');
      nh.delete('content-encoding');
      h = nh;
    } catch (e) {}
    return new Response(bytes, { status: 200, statusText: 'OK', headers: h });
  }

  // Patch synchrone média uniquement : jamais de .m3u8 (le variant
  // "index-xxx.m3u8" sans -muted n'existe pas → 403 prouvé).
  // Construit aussi la carte temporelle (durées EXTINF cumulées) + segByUrl.
  // Gère MPEG-TS (.ts) et fMP4 (.mp4, init-0.mp4 + fragments).
  function patchMedia(text, base) {
    var restored = 0;
    var out = [];
    var lines = text.split('\n');
    var t = 0; // temps cumulé (s)
    var idx = 0; // index segment
    var cur = null; // plage mutée en cours {s,a}
    var newRanges = [];
    var initM = /#EXT-X-MAP:[^\n]*URI="([^"]+)"/.exec(text);
    if (initM) {
      totals.init = initM[1];
      if (/\.mp4(?=[?#]|$)/i.test(initM[1])) totals.ext = 'mp4';
    }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!hasSegMark(line)) {
        // Durées même des lignes non mutées (segments sains / commentaires)
        if (line.charAt(0) !== '#' && isSeg(line.replace(/^\s+|\s+$/g, ''))) {
          var d0 = durOf(lines, i);
          noteExt(line);
          try {
            var vars0 = segmentVariants(absUrl(line, base));
            for (var v0 = 0; v0 < vars0.length; v0++) segByUrl[vars0[v0]] = idx;
          } catch (e) {}
          if (cur) { newRanges.push({ s: cur.s, e: t, a: cur.a, b: idx - 1 }); cur = null; }
          t += d0; idx++;
        }
        out.push(line);
        continue;
      }
      if (line.charAt(0) === '#') {
        if (/URI="[^"]*(?:-muted|-unmuted)[^"]*\.(ts|mp4)/.test(line)) {
          out.push(stripSegMark(line));
          restored++;
        } else { out.push(line); }
        continue;
      }
      var tr = line.replace(/^\s+|\s+$/g, '');
      if (isSeg(tr)) {
        var d = durOf(lines, i);
        noteExt(tr);
        try {
          var vars1 = segmentVariants(absUrl(line, base));
          for (var v1 = 0; v1 < vars1.length; v1++) segByUrl[vars1[v1]] = idx;
        } catch (e) {}
        if (!cur) cur = { s: t, a: idx };
        out.push(stripSegMark(line));
        restored++;
        t += d; idx++;
      } else { out.push(line); } // variant .m3u8 du master → intact
    }
    if (cur) newRanges.push({ s: cur.s, e: t, a: cur.a, b: idx - 1 });
    if (newRanges.length) ranges = newRanges;
    return { text: out.join('\n'), restored: restored };
  }
  function durOf(lines, i) {
    for (var j = i - 1; j >= Math.max(0, i - 3); j--) {
      var m = /#EXTINF:([\d.]+)/.exec(lines[j]);
      if (m) return parseFloat(m[1]) || 0;
    }
    return 10;
  }
  function absUrl(line, base) {
    var tr = line.replace(/^\s+|\s+$/g, '');
    return new URL(tr, base).href;
  }

  var segN = 0;
  var oldFetch = self.fetch;
  function rewriteGqlBody(raw) {
    try {
      var parsed = JSON.parse(raw);
      var items = Array.isArray(parsed) ? parsed : [parsed];
      var touched = false;
      for (var i = 0; i < items.length; i++) {
        var op = items[i];
        if (!op || typeof op !== 'object') continue;
        var v = op.variables;
        var isVodOp = !!(v && (
          v.isVod === true ||
          v.vodID ||
          (v.isLive === false && typeof v.id === 'string' &&
            typeof op.query === 'string' && op.query.indexOf('videoPlaybackAccessToken') !== -1)
        ));
        if (!isVodOp) continue;
        if (op.variables && typeof op.variables === 'object' && 'platform' in op.variables) {
          op.variables.platform = '_';
          touched = true;
        }
        if (typeof op.query === 'string' && /platform\s*:\s*["']web["']/.test(op.query)) {
          op.query = op.query.replace(/platform\s*:\s*["']web["']/g, 'platform: "_"');
          touched = true;
        }
      }
      return touched ? JSON.stringify(parsed) : null;
    } catch (e) {
      return null;
    }
  }
  function fetchRewrittenGql(input, opt, args, url) {
    var isReq = input instanceof Request;
    var rawP;
    if (opt && typeof opt.body === 'string') rawP = Promise.resolve(opt.body);
    else if (isReq) rawP = input.clone().text().catch(function () { return null; });
    else rawP = Promise.resolve(null);
    return rawP.then(function (raw) {
      var nb = raw ? rewriteGqlBody(raw) : null;
      if (!nb) return oldFetch.apply(self, args);
      var h;
      try { h = new Headers(isReq ? input.headers : opt && opt.headers); } catch (e) { h = new Headers(); }
      h.delete('device-id');
      h.delete('x-device-id');
      h.delete('content-length');
      var ni = { method: 'POST', headers: h, body: nb };
      ni.credentials = (opt && opt.credentials) || (isReq && input.credentials) || 'include';
      ni.mode = (opt && opt.mode) || (isReq && input.mode) || 'cors';
      var sig = (opt && opt.signal) || (isReq && input.signal);
      if (sig) ni.signal = sig;
      return oldFetch(url, ni);
    }).catch(function () {
      return oldFetch.apply(self, args);
    });
  }
  self.fetch = function (input, opt) {
    var url = (input instanceof Request) ? input.url : String(input);
    var method = 'GET';
    try {
      method = ((opt && opt.method) || (input instanceof Request && input.method) || 'GET').toUpperCase();
    } catch (e) {}
    if (method === 'POST' && url.indexOf('https://gql.twitch.tv/gql') === 0) {
      return fetchRewrittenGql(input, opt, arguments, url);
    }
    if (method !== 'GET' || (!isM3U8(url) && !isSeg(url))) {
      return oldFetch.apply(this, arguments);
    }

    // --- Segments .ts/.mp4 : original, -unmuted, puis audio_only splicé, puis -muted ---
    if (isSeg(url) && url.indexOf('-muted') === -1) {
      totals.seenTs++; segN++;
      if (segN % 20 === 0) beacon();
      var vars = segmentVariants(url);
      var plain = vars[0], backup = vars[1], muted = vars[2];
      var firstArgs = arguments;
      function fetchUrl(u, first) {
        if (first && u === url) return oldFetch.apply(self, firstArgs);
        if (input instanceof Request) return oldFetch(new Request(u, input));
        return oldFetch(u, opt);
      }
      function probe(u) {
        if (!u || cachedMiss(u)) return Promise.resolve(null);
        var p;
        try { p = fetchUrl(u, false); } catch (e) { return Promise.resolve(null); }
        return Promise.resolve(p).then(function (r) {
          if (!r) return null;
          if (r.ok) return r;
          if (isMissStatus(r.status)) { markMiss(u); cancelResp(r); return null; }
          return r;
        }, function () { return null; });
      }
      var firstP = cachedMiss(url)
        ? Promise.resolve(null)
        : Promise.resolve().then(function () { return fetchUrl(url, true); }).then(function (r) {
            if (r && (r.ok || !isMissStatus(r.status))) return r;
            if (r) { markMiss(url); cancelResp(r); }
            return null;
          }, function () { return null; });
      return firstP.then(function (firstResp) {
        if (firstResp) return firstResp;
        // L'original de cette qualité est purgé : on lance en PARALLÈLE la
        // copie -unmuted, le filet -muted et l'original audio_only via le
        // service worker de l'extension (fetch sans Origin → 200). Le corps
        // des réponses non retenues est annulé dès les en-têtes.
        var backupP = (backup && backup !== url) ? probe(backup) : Promise.resolve(null);
        var mutedP = (muted && muted !== url) ? probe(muted) : Promise.resolve(null);
        var audioUrls = audioSourceUrls(plain);
        var audioBytesP = audioUrls.length ? requestAudioFromExtension(audioUrls) : Promise.resolve(null);
        return Promise.all([backupP, mutedP, audioBytesP]).then(function (res) {
          var br = res[0], mr = res[1], audioBytes = res[2];
          if (br && br.ok) {
            cancelResp(mr);
            totals.fallbacks++;
            beacon();
            return br;
          }
          if (br) cancelResp(br);
          if (mr) {
            if (mr.ok) {
              if (audioBytes && audioBytes.length) {
                return mr.arrayBuffer().then(function (mb) {
                  var mixed = tsSpliceAudio(new Uint8Array(mb), audioBytes);
                  if (mixed) {
                    totals.splices++;
                    totals.fallbacks++;
                    beacon();
                    return responseWithBytes(mixed, mr);
                  }
                  totals.fallbacks++;
                  markFailedUrl(url);
                  beacon();
                  return responseWithBytes(new Uint8Array(mb), mr);
                }, function () {
                  return mr;
                });
              }
              totals.fallbacks++;
              // Le filet muet = original introuvable partout (pastille rouge).
              markFailedUrl(url);
              beacon();
              return mr;
            }
            return mr;
          }
          return Promise.reject(new Error('TVU segment fetch failed'));
        });
      });
    }

    // --- Playlists .m3u8 : patch optimiste immédiat ---
    if (isM3U8(url)) {
      return oldFetch.apply(this, arguments).then(function (resp) {
        if (!resp.ok) return resp;
        totals.seenM3u8++;
        var clone = null;
        try { clone = resp.clone(); } catch (e) {}
        return resp.text().then(function (text) {
          // Master (variants) → intact : ne jamais écraser variantBase avec
          // l'URL usher du master (sinon les téléchargements pointent au mauvais endroit).
          if (text.indexOf('#EXTM3U') === -1 ||
              text.indexOf('#EXT-X-STREAM-INF') !== -1) {
            beacon();
            if (clone) return clone;
            return bodily(resp, text);
          }
          var mt = /#EXT-X-TWITCH-TOTAL-SECS:([\d.]+)/.exec(text);
          if (mt) vodTotal = parseFloat(mt[1]) || vodTotal;
          try { variantBase = url.slice(0, url.lastIndexOf('/') + 1); } catch (e) {}
          if (!hasSegMark(text)) {
            beacon();
            if (clone) return clone;
            return bodily(resp, text);
          }
          var pr = patchMedia(text, url);
          if (pr.restored > 0) {
            totals.playlists++;
            totals.restored += pr.restored;
            totals.lastUrl = url;
          }
          beacon();
          return bodily(resp, pr.text);
        }, function () { return clone || resp; });
      });
    }

    return oldFetch.apply(this, arguments);
  };
})();

/* Playback diagnostics. Does nothing unless the page is opened with ?debug=1.
   Logs every play/pause/seek/rate command (with the calling function), every
   media event and touch, and shows a small HUD with a "Copy log" button. */
(function () {
  if (!/[?&]debug=1/.test(location.search)) return;
  const log = [];
  const t0 = performance.now();
  const stamp = () => ((performance.now() - t0) | 0);
  function add(kind, msg) {
    log.push(stamp() + 'ms ' + kind + ' ' + msg);
    if (log.length > 1500) log.shift();
  }
  window.__dbg = add;
  const idxOf = v => (v && v.dataset && v.dataset.assignedIndex) || '?';
  const isReel = v => v && v.classList && v.classList.contains('reel-video');
  function caller() {
    const lines = (new Error().stack || '').split('\n').slice(3, 6);
    return lines.map(l => (l.match(/at (\S+)/) || l.match(/^(\S+)@/) || [, '?'])[1]).join('<');
  }

  window.addEventListener('error', e => add('ERR', (e.message || '') + ' @' + (e.filename || '').split('/').pop() + ':' + e.lineno));
  window.addEventListener('unhandledrejection', e => add('ERR', 'rejection: ' + (e.reason && (e.reason.message || e.reason))));

  // ---- command tracing ----
  const MP = HTMLMediaElement.prototype;
  const origPlay = MP.play, origPause = MP.pause;
  MP.play = function () { if (isReel(this)) add('CMD', 'play #' + idxOf(this) + ' by ' + caller()); return origPlay.apply(this, arguments); };
  MP.pause = function () { if (isReel(this)) add('CMD', 'pause #' + idxOf(this) + ' by ' + caller()); return origPause.apply(this, arguments); };
  const ct = Object.getOwnPropertyDescriptor(MP, 'currentTime');
  Object.defineProperty(MP, 'currentTime', { configurable: true, get: ct.get, set(v) {
    if (isReel(this)) add('CMD', 'seek #' + idxOf(this) + ' -> ' + (+v).toFixed(2) + ' by ' + caller());
    return ct.set.call(this, v);
  } });
  const pr = Object.getOwnPropertyDescriptor(MP, 'playbackRate');
  Object.defineProperty(MP, 'playbackRate', { configurable: true, get: pr.get, set(v) {
    if (isReel(this)) add('CMD', 'rate #' + idxOf(this) + ' -> ' + v + ' by ' + caller());
    return pr.set.call(this, v);
  } });

  // ---- media events ----
  const EVS = ['play', 'playing', 'pause', 'waiting', 'seeking', 'seeked', 'stalled', 'ratechange', 'ended', 'error', 'loadeddata', 'canplay'];
  const wired = new WeakSet();
  function wire(v) {
    if (wired.has(v)) return; wired.add(v);
    EVS.forEach(e => v.addEventListener(e, () => add('EVT', e + ' #' + idxOf(v) + ' t=' + v.currentTime.toFixed(2) + ' rs=' + v.readyState)));
  }
  new MutationObserver(() => document.querySelectorAll('video.reel-video').forEach(wire))
    .observe(document.documentElement, { childList: true, subtree: true });

  // ---- gestures + first-frame timing ----
  let lastRelease = 0, reported = true;
  ['touchstart', 'touchend'].forEach(n => document.addEventListener(n, () => {
    add('TCH', n);
    if (n === 'touchend') { lastRelease = performance.now(); reported = false; }
  }, true));
  setInterval(() => {
    const v = typeof getActiveReelVideo === 'function' ? getActiveReelVideo() : null;
    if (!v || !v.requestVideoFrameCallback || v._dbgVfc) return;
    v._dbgVfc = true;
    v.requestVideoFrameCallback(() => {
      v._dbgVfc = false;
      if (!reported && performance.now() - lastRelease < 2500) {
        reported = true;
        add('MET', 'release->frame ' + ((performance.now() - lastRelease) | 0) + 'ms #' + idxOf(v));
        hud.last = ((performance.now() - lastRelease) | 0) + 'ms';
      }
    });
  }, 40);

  // ---- HUD ----
  const hud = { last: '-' };
  function build() {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;left:6px;top:calc(env(safe-area-inset-top,0px) + 4px);z-index:2147483647;font:10px/1.35 ui-monospace,Menlo,monospace;color:#9ff;background:rgba(0,0,0,.72);padding:6px 8px;border-radius:8px;max-width:78vw;white-space:pre;pointer-events:none';
    const btn = document.createElement('button');
    btn.textContent = 'Copy log';
    btn.style.cssText = 'position:fixed;right:8px;top:calc(env(safe-area-inset-top,0px) + 4px);z-index:2147483647;font:600 12px system-ui;padding:6px 10px;border-radius:8px;border:0;background:#2dd4bf;color:#04110f';
    btn.onclick = async () => {
      const text = 'UA ' + navigator.userAgent + '\n' + log.join('\n');
      try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }
      catch (e) { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); btn.textContent = 'Copied'; } catch (_) { btn.textContent = 'Failed'; } ta.remove(); }
      setTimeout(() => btn.textContent = 'Copy log', 1500);
    };
    document.body.append(el, btn);
    setInterval(() => {
      const v = typeof getActiveReelVideo === 'function' ? getActiveReelVideo() : null;
      let src = 'none';
      if (v && typeof elAudio !== 'undefined' && elAudio.on) {
        const au = v._aud;
        src = !au ? 'NO-ELEMENT' : au._failed ? 'FAILED(native)' : (reelAudio.nodeVideo === v && !au.paused) ? 'AUDIO-EL playing' : engineOwnsAudio(v) ? 'audio-el idle' : 'loading(native) rs=' + au.readyState;
      } else if (v && typeof reelAudio !== 'undefined') {
        const buf = reelAudio.buffers.get(v.src);
        src = (reelAudio.nodeVideo === v && reelAudio.node) ? 'ENGINE' : (buf && typeof buf === 'object') ? 'engine-idle' : (buf === 'pending' ? 'decoding(native)' : buf === 'none' ? 'FAILED(native)' : 'native');
      }
      el.textContent = v
        ? 'reel #' + idxOf(v) + (v.paused ? ' PAUSED' : ' playing') + '  t=' + v.currentTime.toFixed(2) + '\n' +
          'ready=' + v.readyState + ' net=' + v.networkState + ' rate=' + v.playbackRate + '\n' +
          v.videoWidth + 'x' + v.videoHeight + ' dur=' + (v.duration || 0).toFixed(1) + '\n' +
          'audio: ' + src + (reelAudio.ctx ? ' ctx=' + reelAudio.ctx.state : ' (no WebAudio)') + '\n' +
          'logicalMuted=' + v.muted + ' release->frame ' + hud.last
        : 'no active reel';
    }, 250);
  }
  if (document.body) build(); else document.addEventListener('DOMContentLoaded', build);
})();

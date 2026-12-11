/* ReelPlayer - the ONLY code that touches the reel <video> elements
   (play, pause, seek, rate, muted, src). Everything else just states what it
   WANTS ("clip 7 active, user paused, 2x speed") and reconcile() makes the
   elements match. Because commands are derived from the wanted state instead of
   toggled from the element's current state, spamming taps can never desync it:
   N taps = N flips of one boolean = one final, correct pause/play. */
(function () {
  'use strict';
  const POOL_SIZE = 4;
  const KEEPER_ON = new URLSearchParams(location.search).get('keeper') !== '0';
  const BLESS_SRC = 'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMpbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAMgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlN0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAADIAAAAAAABAAAAAAHLbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAACABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABdm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAATZzdGJsAAAAtnN0c2QAAAAAAAAAAQAAAKZhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFUxhdmM2MC4zMS4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAALGF2Y0MBQsAK/+EAFWdCwAraewEQAAADABAAAAMBQPEiagEABGjOPIAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAABoEAAAaBAAAAAYc3R0cwAAAAAAAAABAAAAAgAABAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAAAgAAAAEAAAAcc3RzegAAAAAAAAAAAAAAAgAAApEAAAAJAAAAFHN0Y28AAAAAAAAAAQAAA1kAAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjYwLjE2LjEwMAAAAAhmcmVlAAACom1kYXQAAAJ7BgX//3fcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY0IHIzMTA4IDMxZTE5ZjkgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDIzIC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MSBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MSBtZT1oZXggc3VibWU9MiBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0wIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MCA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0wIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgc3RpdGNoYWJsZT0xIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUwIGtleWludF9taW49MTAgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD0xMCByYz1jcmYgbWJ0cmVlPTEgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAOZYiEBH///w9FAAEd/4AAAAAFQZogEPU=';
  const dbg = (m) => { try { if (window.__dbg) window.__dbg('PLR', m); } catch (e) {} };

  const host = {
    count: () => 0,
    container: () => null,
    src: () => '',
    onAttach: () => {},
    onChange: () => {},
    onMedia: () => {}
  };
  // What we WANT. Only the setters below change it.
  const want = { active: -1, userPaused: false, hold: false, rate: 1, muted: false, suspended: true };
  const slots = new Map();   // clip index -> slot { idx, video, warm, forcedMuted, playFailed }
  const pool = [];           // every reel <video> ever made
  const saved = {};          // clip index -> last known time (for re-entering a clip)

  /* ---------- audio-session keeper (iOS) ----------
     Pausing an unmuted <video> makes iOS close the page's audio output; the next
     play() reopens it (150-700ms of silence/lag). An inaudible looping <audio>
     keeps it open. Disable with ?keeper=0 to A/B test. */
  let keeper = null;
  let keeperIdx = 0;
  const KEEPER_KINDS = ['blob', 'data'];
  function keeperSrc(kind) {
    const rate = 22050, n = rate * 2;           // 1s of 16-bit mono silence
    const buf = new Uint8Array(44 + n);
    const dv = new DataView(buf.buffer);
    const w = (o, t) => { for (let i = 0; i < t.length; i++) buf[o + i] = t.charCodeAt(i); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + n, true); w(8, 'WAVEfmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n, true);
    if (kind === 'blob') return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    let bin = ''; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
    return 'data:audio/wav;base64,' + btoa(bin);
  }
  function keeperFailed(why) {
    dbg('keeper failed (' + KEEPER_KINDS[keeperIdx] + '): ' + why);
    keeper = null; keeperIdx++;
    if (keeperIdx < KEEPER_KINDS.length) ensureKeeper();
  }
  function ensureKeeper() {
    if (!KEEPER_ON || keeperIdx >= KEEPER_KINDS.length) return;
    try {
      if (!keeper) {
        const a = new Audio(keeperSrc(KEEPER_KINDS[keeperIdx]));
        a.loop = true; a.preload = 'auto'; a.setAttribute('playsinline', '');
        a.addEventListener('play', () => dbg('keeper play (' + KEEPER_KINDS[keeperIdx] + ')'));
        a.addEventListener('pause', () => dbg('keeper pause'));
        a.addEventListener('error', () => { if (keeper === a) keeperFailed('error code ' + (a.error && a.error.code)); });
        keeper = a;
      }
      if (keeper.paused && document.visibilityState === 'visible') {
        const a = keeper;
        const p = a.play();
        if (p && p.catch) p.catch((e) => {
          if (keeper !== a) return;
          if (e && e.name === 'NotSupportedError') keeperFailed('NotSupportedError');
          else dbg('keeper refused ' + (e && e.name));
        });
      }
    } catch (e) { keeperFailed(String(e)); }
  }

  /* ---------- elements ---------- */
  function makeVideo() {
    const v = document.createElement('video');
    v.className = 'reel-video';
    v.loop = true;
    v.muted = true;
    v.preload = 'auto';
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.setAttribute('disablepictureinpicture', '');
    v.setAttribute('x-webkit-airplay', 'deny');
    v.setAttribute('disableremoteplayback', '');
    v.controls = false;
    v._slot = null;
    ['play', 'playing', 'pause', 'loadedmetadata', 'canplay', 'seeked', 'timeupdate'].forEach((t) => {
      v.addEventListener(t, () => onVideoEvent(v, t));
    });
    pool.push(v);
    return v;
  }

  function acquire() {
    for (const v of pool) if (!v._slot) return v;
    return pool.length < POOL_SIZE + 2 ? makeVideo() : null;
  }

  function attach(idx) {
    let s = slots.get(idx);
    const container = host.container(idx);
    if (!container) return null;
    const wantSrc = host.src(idx);
    if (s && s.video.parentNode === container) return s;
    if (s && s.src === wantSrc && s.video.getAttribute('src')) {   // parked: keep what is already loaded
      const ov = container.querySelector('.play-pause-overlay');
      if (ov) container.insertBefore(s.video, ov); else container.appendChild(s.video);
      try { host.onAttach(s.video); } catch (e) {}
      return s;
    }
    if (s) release(idx);
    const v = acquire();
    if (!v) return null;
    s = { idx, video: v, src: wantSrc, warm: 'none', forcedMuted: false, playFailed: false, heals: [], guard: null };
    v._slot = s;
    v.dataset.assignedIndex = String(idx);
    v.muted = true;
    v.playbackRate = 1;
    v.setAttribute('data-src', wantSrc);
    v.src = wantSrc;
    v.preload = 'auto';
    const overlay = container.querySelector('.play-pause-overlay');
    if (overlay) container.insertBefore(v, overlay); else container.appendChild(v);
    try { host.onAttach(v); } catch (e) {}
    slots.set(idx, s);
    return s;
  }

  function release(idx) {
    const s = slots.get(idx);
    if (!s) return;
    const v = s.video;
    if (v.currentTime > 0.05) saved[idx] = v.currentTime;
    slots.delete(idx);
    v._slot = null;
    try { v.pause(); } catch (e) {}
    v.muted = true;
    v.removeAttribute('src');
    v.removeAttribute('data-src');
    try { v.load(); } catch (e) {}
    if (v.parentNode) v.parentNode.removeChild(v);
  }

  /* ---------- reconcile: make every element match 'want' ---------- */
  function startPlay(s, reason) {
    const v = s.video;
    let p;
    try { p = v.play(); } catch (e) { s.playFailed = true; return; }
    if (!p || !p.catch) return;
    p.catch((err) => {
      if (v._slot !== s) return;
      const name = err && err.name;
      dbg('play rejected #' + s.idx + ' ' + name + ' (' + reason + ')');
      if (name === 'NotAllowedError') {
        if (!v.muted) {            // sound not allowed yet: play silently, restore on next gesture
          s.forcedMuted = true;
          v.muted = true;
          reconcile();
        } else {
          s.playFailed = true;     // nothing works until the next user gesture
          host.onChange(s.idx);
        }
      }
      // AbortError = we paused/reloaded meanwhile: expected, intent already decided.
    });
  }

  function applyActive(s) {
    const v = s.video;
    if (!v.getAttribute('src')) return;
    const mute = want.muted || s.forcedMuted;
    if (v.muted !== mute) v.muted = mute;
    if (v.playbackRate !== want.rate) {
      s.guard = { t: v.currentTime, until: performance.now() + 900 };
      v.playbackRate = want.rate;
    }
    s.warm = 'done';
    if (want.userPaused || want.hold) {
      if (!v.paused) v.pause();
    } else if (v.paused && !s.playFailed) {
      startPlay(s, 'active');
    }
  }

  function applyIdle(s) {
    const v = s.video;
    if (!v.getAttribute('src')) return;
    if (!v.muted) v.muted = true;
    if (s.warm === 'none') {
      if (v.readyState >= 2) { s.warm = 'done'; }
      else {
        const a = slots.get(want.active);                // never compete with the clip that is starting
        if (a && a !== s && a.video.isConnected && a.video.readyState < 3 && !want.userPaused) return;
        s.warm = 'running'; startPlay(s, 'warm'); return;
      }
    }
    if (s.warm === 'running') return;          // let it decode its first frame
    if (!v.paused) v.pause();
  }

  function reconcile() {
    slots.forEach((s, idx) => {
      if (!s.video.isConnected) return;               // parked while the feed is rebuilt
      if (idx === want.active && !want.suspended) applyActive(s);
      else applyIdle(s);
    });
  }

  function finishWarm(s) {
    const v = s.video;
    s.warm = 'done';
    if (s.idx === want.active && !want.suspended) return;
    try { v.pause(); } catch (e) {}
    if (v.currentTime > 0) { try { v.currentTime = 0; } catch (e) {} }
  }

  function onVideoEvent(v, type) {
    const s = v._slot;
    if (!s) return;
    if (type === 'playing' && s.warm === 'running') finishWarm(s);
    if ((type === 'canplay' || type === 'playing') && s.idx === want.active) reconcile();   // start neighbour warm-up
    if (type === 'timeupdate') {
      if (s.warm === 'running' && v.currentTime > 0.02) finishWarm(s);
      if (s.guard && performance.now() < s.guard.until && v.currentTime > s.guard.t) s.guard.t = v.currentTime;
    }
    if (type === 'seeked' && s.guard && performance.now() < s.guard.until) {
      // some iOS versions jump to 0 when playbackRate changes: put it back
      const g = s.guard; s.guard = null;
      if (v.currentTime < g.t - 0.4 && g.t < (v.duration || 0) - 0.4) { try { v.currentTime = g.t; } catch (e) {} }
    }
    if (type === 'pause' && s.idx === want.active && !want.suspended && !want.userPaused && !want.hold) {
      // paused by the OS (call, route change...) while we want it playing: heal, but never loop
      const now = performance.now();
      s.heals = s.heals.filter((t) => now - t < 1500);
      if (s.heals.length < 2) { s.heals.push(now); reconcile(); }
    }
    if (type === 'play' || type === 'pause') host.onChange(s.idx);
    host.onMedia(s.idx, type);
  }

  /* ---------- public API ---------- */
  const API = {
    configure(h) { Object.assign(host, h); },

    // Make clip idx the one that plays. Loads idx-1..idx+1, frees the rest.
    setActive(idx, opts) {
      opts = opts || {};
      want.active = idx;
      want.userPaused = !!opts.paused;
      want.hold = false;
      want.rate = 1;
      want.suspended = false;
      if (typeof opts.muted === 'boolean') want.muted = opts.muted;
      const lo = Math.max(0, idx - 1), hi = Math.min(host.count() - 1, idx + 1);
      Array.from(slots.keys()).forEach((i) => { if (i < lo || i > hi) release(i); });
      const order = [idx];
      for (let i = lo; i <= hi; i++) if (i !== idx) order.push(i);
      order.forEach((i) => attach(i));
      const s = slots.get(idx);
      if (s) {
        s.playFailed = false;
        const at = opts.resumeAt !== undefined ? opts.resumeAt : saved[idx];
        delete saved[idx];
        if (typeof at === 'number' && at > 0.05 && Math.abs(s.video.currentTime - at) > 0.3) {
          try { s.video.currentTime = at; } catch (e) {}
        }
      }
      ensureKeeper();
      reconcile();
    },
    setUserPaused(b) { want.userPaused = !!b; reconcile(); },
    setHold(b) { want.hold = !!b; reconcile(); },
    setRate(r) { want.rate = r; reconcile(); },
    setMuted(m) { want.muted = !!m; reconcile(); },
    suspend() { want.suspended = true; reconcile(); },
    reconcile,
    // The feed DOM is being rebuilt: pause, detach, but keep the loaded clips for reuse.
    parkAll() {
      want.suspended = true;
      slots.forEach((s, idx) => {
        const v = s.video;
        if (v.currentTime > 0.05) saved[idx] = v.currentTime;
        try { v.pause(); } catch (e) {}
        if (v.parentNode) v.parentNode.removeChild(v);
      });
    },
    releaseAll() { Array.from(slots.keys()).forEach((i) => { release(i); }); },
    release,
    // Load a clip's video without playing it (used by the import flow).
    prepare(idx) { const s = attach(idx); return s ? s.video : null; },

    // First user gesture: unlock every element for sound + start the keeper.
    bless() {
      ensureKeeper();
      while (pool.length < POOL_SIZE) makeVideo();
      pool.forEach((v) => {
        if (v._blessed || v._slot) return;
        v._blessed = true;
        try {
          v.muted = true; v.src = BLESS_SRC;
          const p = v.play(); if (p && p.catch) p.catch(() => {});
          v.pause(); v.removeAttribute('src'); v.load();
        } catch (e) {}
      });
      let changed = false;
      slots.forEach((s) => {
        if (s.forcedMuted || s.playFailed) { s.forcedMuted = false; s.playFailed = false; changed = true; }
      });
      if (changed) reconcile();
    },

    videoFor(idx) { const s = slots.get(idx); return s ? s.video : null; },
    activeVideo() { return API.videoFor(want.active); },
    activeIndex() { return want.active; },
    indices() { return Array.from(slots.keys()); },
    timeOf(idx) { const s = slots.get(idx); if (s && s.video.currentTime > 0.05) return s.video.currentTime; return saved[idx]; },
    forgetTimes() { Object.keys(saved).forEach((k) => delete saved[k]); },
    isPlaying(idx) { const s = slots.get(idx); return !!s && !s.video.paused; },
    debug() {
      const s = slots.get(want.active);
      const v = s && s.video;
      return {
        want: Object.assign({}, want),
        keeper: !KEEPER_ON ? 'off' : keeperIdx >= KEEPER_KINDS.length ? 'unsupported' : keeper ? (keeper.paused ? 'paused' : 'playing') : 'none',
        slots: Array.from(slots.keys()),
        video: v ? { paused: v.paused, t: v.currentTime, rs: v.readyState, rate: v.playbackRate, muted: v.muted,
                     forcedMuted: s.forcedMuted, failed: s.playFailed } : null
      };
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { ensureKeeper(); reconcile(); }
    else if (keeper) keeper.pause();
  });
  window.ReelPlayer = API;
})();

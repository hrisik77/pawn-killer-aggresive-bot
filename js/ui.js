/* Resick Chess Studio — Analysis page controller.
 * All engine work goes through PatriciaEngine (single lazily-created Worker).
 * User-supplied text (FEN/PGN) is only ever inserted with textContent. */
(function () {
  'use strict';
  const C = ChessLib, F = Fmt;
  const $ = (id) => document.getElementById(id);
  const MAX_THREADS = 8;
  const DEFAULTS = { Hash: 32, Threads: Math.min(4, MAX_THREADS, navigator.hardwareConcurrency || 2), MultiPV: 1, Skill_Level: 21, UCI_Chess960: false };
  const OPTION_UI = { Hash: [1, 512], Threads: [1, Math.min(MAX_THREADS, navigator.hardwareConcurrency || 2)], MultiPV: [1, 10], Skill_Level: [1, 21] };
  const PIECE_IMG = {
    K: 'assets/pieces/wk.png', Q: 'assets/pieces/wq.png', R: 'assets/pieces/wr.png',
    B: 'assets/pieces/wb.png', N: 'assets/pieces/wn.png', P: 'assets/pieces/wp.png',
    k: 'assets/pieces/bk.png', q: 'assets/pieces/bq.png', r: 'assets/pieces/br.png',
    b: 'assets/pieces/bb.png', n: 'assets/pieces/bn.png', p: 'assets/pieces/bp.png',
  };
  const CLASS_ORDER = ['brilliant', 'great', 'best', 'good', 'inaccuracy', 'mistake', 'blunder'];

  /* ---------- state ---------- */
  let positions = [{ fen: C.START_FEN, san: null, uci: null }];
  let gameResult = '*';
  let gameElos = { w: null, b: null };
  let cursor = 0;
  let prevCursor = 0;
  let lastLiveArrows = [];     // [{ uci, color, width }]
  let gameEvals = [];          // whiteScore at position i
  let gameBest = [];           // best UCI move at position i
  let gameBestSan = [];        // best SAN move at position i
  let gameClass = [];          // classifyMove result for move played reaching position i (i >= 1)
  let flipped = false;
  let runToken = 0;
  let running = false;
  let gameRun = false;
  let autoPlayTimer = null;
  let lastBest = null;
  let settings = loadSettings();
  let selectedSq = -1;
  let legalForSelected = [];
  let dragFromSq = -1;
  let exploreMode = false;
  let exploreStack = [];       // [{ fen, san, uci }] starting from the branch point
  let exploreCursor = 0;       // index inside exploreStack
  let exploreReturnCursor = 0; // game cursor to restore when leaving explore mode
  let lastSlideAt = 0;
  const AUTO_PAUSE_CLASSES = new Set(['brilliant', 'inaccuracy', 'mistake', 'blunder']);

  /* ---------- Custom Move Sound Effects ---------- */
  const CUSTOM_SOUNDS = {
    brilliant:  'assets/sounds/brilliant.mp3',
    inaccuracy: 'assets/sounds/inaccuracy.mp3',
    mistake:    'assets/sounds/mistake.mp3',
    blunder:    'assets/sounds/blunder.mp3',
  };
  const customAudioPool = {};
  let activeCustomAudio = null;

  function stopCustomSound() {
    if (activeCustomAudio) {
      try {
        activeCustomAudio.pause();
        activeCustomAudio.currentTime = 0;
      } catch (_) { /* ignore */ }
      activeCustomAudio = null;
    }
  }

  function playCustomSound(key, fallbackFn) {
    const src = CUSTOM_SOUNDS[key];
    if (!src) { if (fallbackFn) fallbackFn(); return; }
    try {
      stopCustomSound();
      if (!customAudioPool[key]) {
        const a = new Audio(src);
        a.preload = 'auto';
        a.volume = 0.35;
        customAudioPool[key] = a;
      }
      const a = customAudioPool[key];
      a.currentTime = 0;
      activeCustomAudio = a;
      const p = a.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => { if (fallbackFn) fallbackFn(); });
      }
    } catch (_) {
      if (fallbackFn) fallbackFn();
    }
  }

  /* ---------- Web Audio Sound Engine ---------- */
  let audioCtx = null;
  function getAudioCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function makeNoiseBuffer(ctx, dur) {
    const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    return buf;
  }

  /** Soft wooden slide + gentle settle tap for normal moves. */
  function playSlideSound(isCapture) {
    try {
      const ctx = getAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;

      // Filtered noise whoosh (wood sliding across wood)
      const noise = ctx.createBufferSource();
      noise.buffer = makeNoiseBuffer(ctx, 0.16);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(isCapture ? 950 : 620, now);
      bp.frequency.exponentialRampToValueAtTime(isCapture ? 1850 : 1200, now + 0.08);
      bp.frequency.exponentialRampToValueAtTime(420, now + 0.15);
      bp.Q.value = 1.8;

      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.0001, now);
      ng.gain.linearRampToValueAtTime(isCapture ? 0.13 : 0.075, now + 0.03);
      ng.gain.exponentialRampToValueAtTime(0.0001, now + 0.15);
      noise.connect(bp); bp.connect(ng); ng.connect(ctx.destination);
      noise.start(now); noise.stop(now + 0.16);

      // Warm wooden settle "tock"
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      const settleAt = now + (isCapture ? 0.07 : 0.09);
      osc.frequency.setValueAtTime(isCapture ? 260 : 190, settleAt);
      osc.frequency.exponentialRampToValueAtTime(isCapture ? 92 : 76, settleAt + 0.065);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.0001, settleAt);
      og.gain.linearRampToValueAtTime(isCapture ? 0.22 : 0.13, settleAt + 0.006);
      og.gain.exponentialRampToValueAtTime(0.0001, settleAt + 0.075);
      osc.connect(og); og.connect(ctx.destination);
      osc.start(settleAt); osc.stop(settleAt + 0.08);
    } catch (_) { /* audio blocked */ }
  }

  /** Gradual rising swell blooming into a rich resonant impact for Brilliant (!!) moves. */
  function playBrilliantSound() {
    try {
      const ctx = getAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;

      // 1. Gradual shimmering swell (0.00s -> 0.34s)
      const swell = ctx.createBufferSource();
      swell.buffer = makeNoiseBuffer(ctx, 0.45);
      const sFilter = ctx.createBiquadFilter();
      sFilter.type = 'bandpass';
      sFilter.frequency.setValueAtTime(320, now);
      sFilter.frequency.exponentialRampToValueAtTime(2800, now + 0.34);
      sFilter.Q.value = 3.2;
      const sg = ctx.createGain();
      sg.gain.setValueAtTime(0.0001, now);
      sg.gain.exponentialRampToValueAtTime(0.14, now + 0.32);
      sg.gain.exponentialRampToValueAtTime(0.0001, now + 0.44);
      swell.connect(sFilter); sFilter.connect(sg); sg.connect(ctx.destination);
      swell.start(now); swell.stop(now + 0.45);

      // 2. Deep cinematic impact hit at peak (0.33s)
      const hitAt = now + 0.33;
      const sub = ctx.createOscillator();
      sub.type = 'sine';
      sub.frequency.setValueAtTime(145, hitAt);
      sub.frequency.exponentialRampToValueAtTime(46, hitAt + 0.42);
      const subG = ctx.createGain();
      subG.gain.setValueAtTime(0.0001, hitAt);
      subG.gain.linearRampToValueAtTime(0.32, hitAt + 0.015);
      subG.gain.exponentialRampToValueAtTime(0.0001, hitAt + 0.52);
      sub.connect(subG); subG.connect(ctx.destination);
      sub.start(hitAt); sub.stop(hitAt + 0.55);

      // 3. Radiant crystalline chord bloom (D5 - A5 - D6 - F#6)
      [587.33, 880.0, 1174.66, 1479.98].forEach((freq, idx) => {
        const t = hitAt + idx * 0.032;
        const o = ctx.createOscillator();
        o.type = idx % 2 === 0 ? 'sine' : 'triangle';
        o.frequency.setValueAtTime(freq, t);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(0.075 / (idx * 0.35 + 1), t + 0.025);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.95);
        o.connect(g); g.connect(ctx.destination);
        o.start(t); o.stop(t + 1.0);
      });
    } catch (_) { /* audio blocked */ }
  }

  /** Heavy low thud for Blunder (??) moves. */
  function playBlunderSound() {
    try {
      const ctx = getAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(160, now);
      o.frequency.exponentialRampToValueAtTime(62, now + 0.28);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(460, now);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(0.16, now + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
      o.connect(lp); lp.connect(g); g.connect(ctx.destination);
      o.start(now); o.stop(now + 0.36);
    } catch (_) { /* audio blocked */ }
  }

  /** Grand resonant chord for Checkmate / Victory. */
  function playMateSound() {
    try {
      const ctx = getAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      [196.0, 293.66, 392.0, 587.33].forEach((freq, i) => {
        const o = ctx.createOscillator();
        o.type = i === 0 ? 'triangle' : 'sine';
        o.frequency.setValueAtTime(freq, now + i * 0.04);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, now + i * 0.04);
        g.gain.linearRampToValueAtTime(0.11 / (i * 0.25 + 1), now + i * 0.04 + 0.05);
        g.gain.exponentialRampToValueAtTime(0.0001, now + 1.45);
        o.connect(g); g.connect(ctx.destination);
        o.start(now + i * 0.04); o.stop(now + 1.5);
      });
    } catch (_) { /* audio blocked */ }
  }

  const engine = new PatriciaEngine({ onStatus: setStatus, idleUnloadMs: 5 * 60 * 1000 });
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /* ---------- settings ---------- */
  function loadSettings() {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('patricia-settings') || '{}')); }
    catch (e) { return Object.assign({}, DEFAULTS); }
  }
  function saveSettings() {
    try { localStorage.setItem('patricia-settings', JSON.stringify(settings)); } catch (e) { /* storage unavailable */ }
  }
  function initSettingsUi() {
    for (const [name, [lo, hi]] of Object.entries(OPTION_UI)) {
      const el = $('o_' + name);
      if (!el) continue;
      el.min = lo; el.max = hi;
      el.value = clamp(settings[name], lo, hi);
      settings[name] = +el.value;
      el.addEventListener('change', () => {
        const v = clamp(Math.round(+el.value || lo), lo, hi);
        el.value = v; settings[name] = v; saveSettings();
        applySettings({ [name]: v });
      });
    }
    const c = $('o_UCI_Chess960');
    if (c) {
      c.checked = !!settings.UCI_Chess960;
      c.addEventListener('change', () => {
        settings.UCI_Chess960 = c.checked; saveSettings();
        applySettings({ UCI_Chess960: c.checked });
      });
    }
    $('cfgNote').textContent = 'Limits: Hash ≤ 512 MB · Threads ≤ ' + OPTION_UI.Threads[1] + ' · MultiPV ≤ 10 (2+ recommended for Great move detection).';
    engine.configure(settings);
  }
  async function applySettings(partial) {
    try {
      const applied = await engine.configure(partial);
      if (Object.keys(applied).length) say('Applied: ' + Object.entries(applied).map(([k, v]) => k + '=' + v).join(', '), 'ok');
      if (running && $('follow').checked) restartAnalysis();
    } catch (e) { say(e.message, 'err'); }
  }

  /* ---------- status / messages ---------- */
  function setStatus(s, detail) {
    const dot = $('dot');
    const stText = $('statusText');
    if (dot) dot.className = 'dot ' + s;
    if (stText) {
      const text = {
        idle: 'Engine not loaded',
        loading: 'Loading Resick…',
        ready: 'Ready',
        analysing: 'Analysing…',
        error: 'Engine error: ' + (detail || 'unknown'),
      }[s] || s;
      stText.textContent = text;
    }
    if (s === 'analysing') setPatriciaMood('thinking', 'Thinking…');
  }
  function say(t, kind) {
    const m = $('msg');
    m.textContent = t || '';
    m.className = 'msg' + (kind ? ' ' + kind : '');
  }

  /* ---------- Patricia Rabbit Analyst UI ---------- */
  function setPatriciaMood(mood, pillText) {
    const card = $('patriciaCard');
    card.dataset.mood = mood || 'idle';
    $('patMoodPill').textContent = pillText || (mood ? mood.charAt(0).toUpperCase() + mood.slice(1) : 'Ready');
  }

  function updatePatriciaPanel(cls, san, bestSan) {
    const pill = $('moveClassPill');
    const lossEl = $('moveLoss');
    if (cls) {
      pill.hidden = false;
      pill.style.color = cls.color;
      pill.style.background = cls.bg;
      pill.style.borderColor = cls.color;
      $('moveClassSym').textContent = cls.symbol;
      $('moveClassLbl').textContent = cls.label;
      $('patComment').textContent = F.patriciaComment(cls, san, bestSan);
      setPatriciaMood(cls.mood, cls.label);
      lossEl.textContent = cls.cpLoss > 0 ? '-' + (cls.cpLoss / 100).toFixed(2) : '0.00';
      lossEl.style.color = cls.color;
      $('btnReplayFx').hidden = !(cls.key === 'brilliant' || cls.key === 'blunder');
    } else {
      pill.hidden = true;
      lossEl.textContent = '–';
      lossEl.style.color = '';
      $('btnReplayFx').hidden = true;
      if (!running) {
        setPatriciaMood('idle', 'Watching');
        $('patComment').textContent = cursor === 0
          ? 'Meow... I mean, hello. I like chess. Do you want to play a game? I love to play.'
          : F.patriciaComment(null);
      }
    }
  }

  /* ---------- Board coordinates & rendering ---------- */
  function sqToGrid(sq0x88) {
    const rank = sq0x88 >> 4;
    const file = sq0x88 & 15;
    const col = flipped ? 7 - file : file;
    const row = flipped ? rank : 7 - rank;
    return { col, row };
  }

  const ARROW_PALETTE = [
    { color: 'rgba(255, 191, 0, 0.92)', width: 15 }, // Best (PV 1)
    { color: 'rgba(255, 255, 255, 0.62)', width: 11 }, // 2nd best (PV 2)
    { color: 'rgba(217, 164, 0, 0.55)', width: 9 },   // 3rd best (PV 3)
  ];

  function renderArrows(items) {
    const svg = $('boardArrow');
    svg.textContent = '';
    const list = (items || []).filter((it) => it && it.uci && it.uci.length >= 4).slice(0, 3);
    if (!list.length) return;

    const ns = 'http://www.w3.org/2000/svg';
    const defs = document.createElementNS(ns, 'defs');
    list.forEach((it, idx) => {
      const style = ARROW_PALETTE[idx] || ARROW_PALETTE[0];
      const marker = document.createElementNS(ns, 'marker');
      marker.setAttribute('id', 'arrHead-' + idx);
      marker.setAttribute('markerWidth', '4.2');
      marker.setAttribute('markerHeight', '4.2');
      marker.setAttribute('refX', '2.2');
      marker.setAttribute('refY', '2.1');
      marker.setAttribute('orient', 'auto');
      const poly = document.createElementNS(ns, 'polygon');
      poly.setAttribute('points', '0 0, 4.2 2.1, 0 4.2');
      poly.setAttribute('fill', it.color || style.color);
      marker.appendChild(poly);
      defs.appendChild(marker);
    });
    svg.appendChild(defs);

    // Draw lower-priority arrows first so Best (idx 0) sits cleanly on top
    for (let idx = list.length - 1; idx >= 0; idx--) {
      const it = list[idx];
      const style = ARROW_PALETTE[idx] || ARROW_PALETTE[0];
      const from = C.sqFrom(it.uci.slice(0, 2));
      const to = C.sqFrom(it.uci.slice(2, 4));
      const a = sqToGrid(from);
      const b = sqToGrid(to);
      const x1 = a.col * 100 + 50, y1 = a.row * 100 + 50;
      const x2 = b.col * 100 + 50, y2 = b.row * 100 + 50;
      const dx = x2 - x1, dy = y2 - y1;
      const len = Math.hypot(dx, dy);
      if (len < 10) continue;
      const ux = dx / len, uy = dy / len;
      const endX = x2 - ux * 24, endY = y2 - uy * 24;

      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', x1); line.setAttribute('y1', y1);
      line.setAttribute('x2', endX); line.setAttribute('y2', endY);
      line.setAttribute('stroke', it.color || style.color);
      line.setAttribute('stroke-width', String(it.width || style.width));
      line.setAttribute('stroke-linecap', 'round');
      line.setAttribute('marker-end', 'url(#arrHead-' + idx + ')');
      svg.appendChild(line);
    }
  }

  function renderArrow(uci) {
    if (lastLiveArrows.length) {
      renderArrows(lastLiveArrows);
    } else if (uci) {
      renderArrows([{ uci }]);
    } else {
      renderArrows([]);
    }
  }

  function renderSqBadge(uci, cls) {
    const layer = $('badgeLayer');
    layer.textContent = '';
    if (!uci || uci.length < 4 || !cls) return;
    const to = C.sqFrom(uci.slice(2, 4));
    const g = sqToGrid(to);
    const el = document.createElement('div');
    el.className = 'sq-badge badge-' + cls.key;
    el.style.left = (g.col * 12.5 + 9.2) + '%';
    el.style.top = (g.row * 12.5 + 0.5) + '%';
    el.style.background = cls.color;
    el.textContent = cls.symbol;
    el.title = cls.label;
    layer.appendChild(el);
  }

  function triggerMoveFx(uci, cls) {
    const fx = $('fxLayer');
    const flash = $('boardFlash');
    const stage = $('boardStage');
    fx.textContent = '';
    flash.className = 'board-flash';
    stage.classList.remove('shake-blunder');

    if (!cls || !uci || uci.length < 4) return;
    if (cls.key !== 'brilliant' && cls.key !== 'blunder') return;

    const to = C.sqFrom(uci.slice(2, 4));
    const g = sqToGrid(to);
    const cx = (g.col + 0.5) * 12.5;
    const cy = (g.row + 0.5) * 12.5;

    // Force reflow so re-triggering animations works every time
    void flash.offsetWidth;
    void stage.offsetWidth;

    const ring = document.createElement('div');
    ring.className = 'fx-ring';
    ring.style.left = (g.col * 12.5) + '%';
    ring.style.top = (g.row * 12.5) + '%';
    ring.style.color = cls.color;
    fx.appendChild(ring);

    if (cls.key === 'brilliant') {
      flash.classList.add('flash-brilliant');
      const glyphs = ['✦', '★', '✧', '!!', '✦', '✧', '★', '✦'];
      for (let i = 0; i < glyphs.length; i++) {
        const ang = (Math.PI * 2 * i) / glyphs.length;
        const dist = 58 + (i % 2) * 32;
        const p = document.createElement('span');
        p.className = 'fx-particle';
        p.textContent = glyphs[i];
        p.style.left = cx + '%';
        p.style.top = cy + '%';
        p.style.color = i % 2 === 0 ? '#42fff6' : '#ffe17d';
        p.style.setProperty('--dx', Math.round(Math.cos(ang) * dist) + 'px');
        p.style.setProperty('--dy', Math.round(Math.sin(ang) * dist) + 'px');
        p.style.setProperty('--rot', ((i % 2 ? 1 : -1) * 40) + 'deg');
        fx.appendChild(p);
      }
    } else if (cls.key === 'blunder') {
      flash.classList.add('flash-blunder');
      stage.classList.add('shake-blunder');
      const glyphs = ['??', '✕', '!', '✕', '??', '!'];
      for (let i = 0; i < glyphs.length; i++) {
        const ang = (Math.PI * 2 * i) / glyphs.length + 0.3;
        const dist = 52 + (i % 2) * 24;
        const p = document.createElement('span');
        p.className = 'fx-particle';
        p.textContent = glyphs[i];
        p.style.left = cx + '%';
        p.style.top = cy + '%';
        p.style.color = i % 2 === 0 ? '#ff6b57' : '#ffcf5c';
        p.style.setProperty('--dx', Math.round(Math.cos(ang) * dist) + 'px');
        p.style.setProperty('--dy', Math.round(Math.sin(ang) * dist) + 'px');
        p.style.setProperty('--rot', ((i % 2 ? 1 : -1) * 28) + 'deg');
        fx.appendChild(p);
      }
    }

    setTimeout(() => {
      if (fx.contains(ring)) fx.textContent = '';
    }, 1050);
  }

  function findKingSq(st, side) {
    const target = side === 'w' ? 'K' : 'k';
    for (let s = 0; s < 128; s++) {
      if (s & 0x88) { s += 7; continue; }
      if (st.b[s] === target) return s;
    }
    return -1;
  }

  function clearMateBanner() {
    const old = $('fxLayer').querySelector('.mate-banner');
    if (old) old.remove();
  }

  function triggerEndFx(kind, winnerLabel) {
    const fx = $('fxLayer');
    const flash = $('boardFlash');
    const stage = $('boardStage');
    fx.textContent = '';
    flash.className = 'board-flash';
    stage.classList.remove('shake-blunder');
    void flash.offsetWidth;
    void stage.offsetWidth;

    flash.classList.add('flash-mate');
    if (kind === 'checkmate') stage.classList.add('shake-blunder');

    // Golden + festive confetti burst across the board
    const colors = ['#ffd166', '#fff3b0', '#fa412d', '#42fff6', '#f24a72', '#ffffff'];
    for (let i = 0; i < 36; i++) {
      const c = document.createElement('div');
      c.className = 'fx-confetti';
      c.style.left = (Math.random() * 96 + 2).toFixed(1) + '%';
      c.style.background = colors[i % colors.length];
      c.style.setProperty('--sway', Math.round((Math.random() - 0.5) * 140) + 'px');
      c.style.setProperty('--spin', Math.round(360 + Math.random() * 540) * (Math.random() > 0.5 ? 1 : -1) + 'deg');
      c.style.setProperty('--dur', (1.7 + Math.random() * 1.1).toFixed(2) + 's');
      c.style.setProperty('--delay', (Math.random() * 0.35).toFixed(2) + 's');
      fx.appendChild(c);
    }

    // Checkmated king shockwave ring
    const st = C.parseFen(positions[cursor].fen);
    if (kind === 'checkmate') {
      const kSq = findKingSq(st, st.turn);
      if (kSq >= 0) {
        const g = sqToGrid(kSq);
        const ring = document.createElement('div');
        ring.className = 'fx-ring';
        ring.style.left = (g.col * 12.5) + '%';
        ring.style.top = (g.row * 12.5) + '%';
        ring.style.color = '#ffd166';
        fx.appendChild(ring);
      }
    }

    // Overlay banner (click to dismiss)
    const banner = document.createElement('div');
    banner.className = 'mate-banner';
    const card = document.createElement('div');
    card.className = 'mate-card';
    const crown = document.createElement('div');
    crown.className = 'mate-crown';
    crown.textContent = kind === 'checkmate' ? '♛' : '🏆';
    const title = document.createElement('div');
    title.className = 'mate-title';
    title.textContent = kind === 'checkmate' ? 'Checkmate!' : 'Victory!';
    const sub = document.createElement('div');
    sub.className = 'mate-sub';
    sub.textContent = winnerLabel;
    const hintEl = document.createElement('div');
    hintEl.className = 'mate-hint';
    hintEl.textContent = 'Click to dismiss';
    card.append(crown, title, sub, hintEl);
    banner.appendChild(card);
    banner.addEventListener('click', () => banner.remove());
    fx.appendChild(banner);
  }

  function computeSlideMoves(fromIdx, toIdx) {
    const slides = new Map(); // destination sq0x88 -> source sq0x88
    if (fromIdx === toIdx || Math.abs(toIdx - fromIdx) !== 1) return slides;
    const forward = toIdx === fromIdx + 1;
    const moveUci = forward ? positions[toIdx].uci : positions[fromIdx].uci;
    if (!moveUci || moveUci.length < 4) return slides;
    const uFrom = C.sqFrom(moveUci.slice(0, 2));
    const uTo = C.sqFrom(moveUci.slice(2, 4));
    const destSq = forward ? uTo : uFrom;
    const srcSq = forward ? uFrom : uTo;
    slides.set(destSq, srcSq);

    // Handle castling rook slide too
    const beforeSt = C.parseFen(positions[forward ? fromIdx : toIdx].fen);
    const movedPiece = beforeSt.b[uFrom];
    if (movedPiece && movedPiece.toUpperCase() === 'K' && Math.abs((uTo & 15) - (uFrom & 15)) === 2) {
      const rank = uFrom & 0x70;
      const kingside = (uTo & 15) > (uFrom & 15);
      const rFrom = rank + (kingside ? 7 : 0);
      const rTo = rank + (kingside ? 5 : 3);
      if (forward) slides.set(rTo, rFrom);
      else slides.set(rFrom, rTo);
    }
    return slides;
  }

  function currentPosObj() {
    if (exploreMode && exploreStack[exploreCursor]) return exploreStack[exploreCursor];
    return positions[cursor];
  }

  function clearSelection() {
    selectedSq = -1;
    legalForSelected = [];
  }

  function exitExploreMode(shouldRender = true) {
    if (!exploreMode) return;
    exploreMode = false;
    exploreStack = [];
    exploreCursor = 0;
    clearSelection();
    if ($('btnBackToGame')) $('btnBackToGame').hidden = true;
    if (shouldRender) goTo(exploreReturnCursor, false);
  }

  function playInteractiveMove(fromSq, toSq, fromDrag) {
    const pos = currentPosObj();
    const st = C.parseFen(pos.fen);
    const legal = C.legalMoves(st);
    const candidates = legal.filter((m) => m.from === fromSq && m.to === toSq);
    if (!candidates.length) return false;
    // Prefer queen promotion for quick interactive exploration
    const move = candidates.find((m) => m.promo === 'Q') || candidates[0];
    const uci = C.moveToUci(move);
    const san = C.moveToSan(st, move, legal);
    const nextSt = C.applyMove(st, move);
    const nextFen = C.toFen(nextSt);

    stopAutoPlay();
    clearSelection();

    // If not exploring and user played the exact next move of the game, just advance
    if (!exploreMode && cursor + 1 < positions.length && positions[cursor + 1].uci === uci) {
      if (fromDrag) {
        // Already dragged to destination — don't replay a redundant slide from origin
        goTo(cursor + 1, false);
        playSlideSound(Boolean(san && san.includes('x')));
      } else {
        goTo(cursor + 1, true);
      }
      return true;
    }

    // Enter or continue non-destructive exploration mode
    if (!exploreMode) {
      exploreMode = true;
      exploreReturnCursor = cursor;
      exploreStack = [{ fen: pos.fen, san: pos.san, uci: pos.uci }];
      exploreCursor = 0;
    } else {
      exploreStack = exploreStack.slice(0, exploreCursor + 1);
    }

    exploreStack.push({ fen: nextFen, san, uci });
    exploreCursor = exploreStack.length - 1;
    lastLiveArrows = [];
    lastBest = null;
    if ($('btnBackToGame')) $('btnBackToGame').hidden = false;

    const isCap = Boolean(san && san.includes('x'));
    setPatriciaMood('idle', 'Exploring');
    $('patComment').textContent = 'Trying ' + san + '… Click “↩ Back to game” anytime to return.';
    if ($('moveClassPill')) $('moveClassPill').hidden = true;
    if ($('moveLoss')) { $('moveLoss').textContent = '–'; $('moveLoss').style.color = ''; }
    if ($('btnReplayFx')) $('btnReplayFx').hidden = true;

    const slideArg = fromDrag ? null : { from: fromSq, to: toSq };
    // Include castling rook slide on interactive click-to-move
    if (slideArg && move.castle) {
      const rank = fromSq & 0x70;
      const ks = move.castle === 'K';
      slideArg.rookFrom = rank + (ks ? 7 : 0);
      slideArg.rookTo = rank + (ks ? 5 : 3);
    }
    renderBoard(null, false, slideArg);
    playSlideSound(isCap);

    // Automatically run a quick engine check on the explored position when not reviewing
    if (!gameRun) {
      const my = ++runToken;
      const expFen = nextFen;
      const expSt = C.parseFen(expFen);
      const status = C.gameStatus(expSt);
      if (status === 'checkmate') {
        const winner = expSt.turn === 'w' ? 'Black wins by checkmate' : 'White wins by checkmate';
        setPatriciaMood('checkmate', 'Checkmate');
        triggerEndFx('checkmate', winner);
        playMateSound();
      } else if (status !== 'stalemate') {
        engine.analyse({ fen: expFen }, { movetime: 220 }, (_info, byPv) => {
          if (my === runToken && exploreMode && currentPosObj().fen === expFen) showInfo(expSt, byPv);
        }).then((r) => {
          if (my === runToken && exploreMode && currentPosObj().fen === expFen && r.lines && r.lines[1]) {
            showInfo(expSt, r.lines);
          }
        }).catch(() => {});
      }
    }
    return true;
  }

  function handleSquareClick(sq, st) {
    if (selectedSq >= 0) {
      const isTarget = legalForSelected.some((m) => m.to === sq);
      if (isTarget) {
        playInteractiveMove(selectedSq, sq);
        return;
      }
    }
    const piece = st.b[sq];
    const isMine = piece && ((st.turn === 'w' && piece === piece.toUpperCase()) || (st.turn === 'b' && piece === piece.toLowerCase()));
    if (isMine && sq !== selectedSq) {
      selectedSq = sq;
      legalForSelected = C.legalMoves(st).filter((m) => m.from === sq);
    } else {
      clearSelection();
    }
    renderBoard(null, false);
  }

  function renderBoard(bestHl, withFx, manualSlide) {
    // Always clear previous overlays/banners/shake so stepping away dismisses them
    $('fxLayer').textContent = '';
    $('boardFlash').className = 'board-flash';
    $('boardStage').classList.remove('shake-blunder');

    const pos = currentPosObj();
    const st = C.parseFen(pos.fen);
    const status = C.gameStatus(st);
    const matedKingSq = status === 'checkmate' ? findKingSq(st, st.turn) : -1;
    const isFinalWin = !exploreMode && cursor > 0 && cursor === positions.length - 1 && (gameResult === '1-0' || gameResult === '0-1');
    const slides = manualSlide
      ? (() => {
          const m = new Map([[manualSlide.to, manualSlide.from]]);
          if (manualSlide.rookFrom !== undefined && manualSlide.rookTo !== undefined) {
            m.set(manualSlide.rookTo, manualSlide.rookFrom);
          }
          return m;
        })()
      : (withFx && !exploreMode ? computeSlideMoves(prevCursor, cursor) : new Map());
    const pendingSlides = [];
    const b = $('board');
    const boardRect = b.getBoundingClientRect();
    const sqPx = boardRect.width > 0 ? boardRect.width / 8 : 80;
    b.textContent = '';

    const lastUci = pos.uci;
    const lastFrom = lastUci ? C.sqFrom(lastUci.slice(0, 2)) : -1;
    const lastTo = lastUci ? C.sqFrom(lastUci.slice(2, 4)) : -1;
    const cls = (!exploreMode && cursor > 0) ? gameClass[cursor] : null;
    const targetSet = new Map();
    for (const m of legalForSelected) targetSet.set(m.to, Boolean(st.b[m.to] || m.ep));

    for (let i = 0; i < 64; i++) {
      const r = flipped ? i >> 3 : 7 - (i >> 3);
      const f = flipped ? 7 - (i & 7) : i & 7;
      const sq = r * 16 + f;
      const d = document.createElement('div');
      d.className = 'sq ' + ((r + f) % 2 ? 'l' : 'd');
      d.dataset.sq = String(sq);

      if (sq === lastFrom || sq === lastTo) d.classList.add('hl');
      if (bestHl && (bestHl.from === sq || bestHl.to === sq)) d.classList.add('hl-best');
      if (sq === selectedSq) d.classList.add('sq-selected');
      if (sq === matedKingSq) {
        d.classList.add('sq-mated');
      } else if (cls && sq === lastTo) {
        if (cls.key === 'brilliant') d.classList.add('sq-brilliant');
        if (cls.key === 'blunder') d.classList.add('sq-blunder');
      }

      if ((i & 7) === 0) {
        const cr = document.createElement('span');
        cr.className = 'coord-r';
        cr.textContent = String(r + 1);
        d.appendChild(cr);
      }
      if ((i >> 3) === 7) {
        const cf = document.createElement('span');
        cf.className = 'coord-f';
        cf.textContent = 'abcdefgh'[f];
        d.appendChild(cf);
      }

      const p = st.b[sq];
      const isTurnPiece = p && ((st.turn === 'w' && p === p.toUpperCase()) || (st.turn === 'b' && p === p.toLowerCase()));
      if (isTurnPiece) d.classList.add('draggable-piece');

      if (p && PIECE_IMG[p]) {
        const im = document.createElement('img');
        im.className = 'piece-img';
        im.src = PIECE_IMG[p];
        im.alt = p;
        im.draggable = Boolean(isTurnPiece);
        if (isTurnPiece) {
          im.addEventListener('dragstart', (ev) => {
            dragFromSq = sq;
            selectedSq = sq;
            legalForSelected = C.legalMoves(st).filter((m) => m.from === sq);
            if (ev.dataTransfer) {
              ev.dataTransfer.setData('text/plain', String(sq));
              ev.dataTransfer.effectAllowed = 'move';
            }
            // Show dots after drag starts
            setTimeout(() => {
              for (const m of legalForSelected) {
                const tEl = b.querySelector('[data-sq="' + m.to + '"]');
                if (tEl && !tEl.querySelector('.move-dot, .move-ring')) {
                  const dot = document.createElement('span');
                  dot.className = (st.b[m.to] || m.ep) ? 'move-ring' : 'move-dot';
                  tEl.appendChild(dot);
                }
              }
            }, 0);
          });
          im.addEventListener('dragend', () => {
            dragFromSq = -1;
            b.querySelectorAll('.sq-drop-hover').forEach((el) => el.classList.remove('sq-drop-hover'));
          });
        }
        if (slides.has(sq)) {
          const srcG = sqToGrid(slides.get(sq));
          const dstG = sqToGrid(sq);
          const dxPx = (srcG.col - dstG.col) * sqPx;
          const dyPx = (srcG.row - dstG.row) * sqPx;
          im.dataset.startTx = 'translate3d(' + dxPx.toFixed(1) + 'px, ' + dyPx.toFixed(1) + 'px, 0)';
          pendingSlides.push(im);
        }
        d.appendChild(im);
      }

      if (targetSet.has(sq)) {
        const marker = document.createElement('span');
        marker.className = targetSet.get(sq) ? 'move-ring' : 'move-dot';
        d.appendChild(marker);
      }

      d.addEventListener('click', () => handleSquareClick(sq, st));
      d.addEventListener('dragover', (ev) => {
        if (dragFromSq < 0) return;
        if (legalForSelected.some((m) => m.to === sq)) {
          ev.preventDefault();
          d.classList.add('sq-drop-hover');
        }
      });
      d.addEventListener('dragleave', () => d.classList.remove('sq-drop-hover'));
      d.addEventListener('drop', (ev) => {
        ev.preventDefault();
        d.classList.remove('sq-drop-hover');
        const from = dragFromSq >= 0 ? dragFromSq : Number(ev.dataTransfer && ev.dataTransfer.getData('text/plain'));
        dragFromSq = -1;
        if (Number.isFinite(from) && from >= 0) playInteractiveMove(from, sq, true);
      });

      b.appendChild(d);
    }

    if (pendingSlides.length) {
      const nowMs = performance.now();
      const fastStep = (nowMs - lastSlideAt) < 220;
      lastSlideAt = nowMs;
      const dur = fastStep ? 130 : 200;
      for (const im of pendingSlides) {
        const startTransform = im.dataset.startTx;
        if (!startTransform) continue;
        im.style.zIndex = '8';
        if (typeof im.animate === 'function') {
          const anim = im.animate(
            [
              { transform: startTransform, filter: 'drop-shadow(0 8px 14px rgba(0, 0, 0, 0.45))' },
              { transform: 'translate3d(0, 0, 0)', filter: 'drop-shadow(0 2px 3px rgba(0, 0, 0, 0.35))' },
            ],
            { duration: dur, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'none' }
          );
          anim.onfinish = () => { im.style.zIndex = ''; };
        }
      }
    }

    const didMove = withFx && slides.size > 0 && !exploreMode;
    const isCaptureMove = Boolean(pos.san && pos.san.includes('x'));
    if (!exploreMode) prevCursor = cursor;
    $('fenNow').textContent = pos.fen;
    $('fenInput').value = pos.fen;
    if ($('turnPill')) {
      $('turnPill').textContent = (st.turn === 'w' ? 'White to move' : 'Black to move') + (exploreMode ? ' · Exploring' : '');
      $('turnPill').className = 'turn-pill ' + st.turn;
    }

    // If the player just made an inaccuracy/mistake/blunder, show the arrow for
    // what they SHOULD have played (on the previous board position) so the arrow
    // matches Resick's commentary instead of confusingly showing the opponent's reply.
    const isErrorMove = cls && (cls.key === 'inaccuracy' || cls.key === 'mistake' || cls.key === 'blunder');
    const reviewArrowUci = exploreMode
      ? (lastBest || null)
      : (isErrorMove && gameBest[cursor - 1]
          ? gameBest[cursor - 1]
          : (lastBest || gameBest[cursor] || null));
    if (!exploreMode && isErrorMove && gameBest[cursor - 1] && !lastLiveArrows.length) {
      renderArrows([{ uci: gameBest[cursor - 1], color: 'rgba(129, 182, 76, 0.92)', width: 15 }]);
    } else {
      renderArrow(reviewArrowUci);
    }
    renderSqBadge(lastUci, cls);
    if (withFx && !exploreMode && status === 'checkmate') {
      const winner = st.turn === 'w' ? 'Black wins by checkmate' : 'White wins by checkmate';
      setPatriciaMood('checkmate', 'Checkmate');
      $('patComment').textContent = 'Checkmate! ' + winner + '. What a satisfying end... hehe.';
      $('btnReplayFx').hidden = false;
      triggerEndFx('checkmate', winner);
      playMateSound();
    } else if (withFx && !exploreMode && isFinalWin) {
      const winner = gameResult === '1-0' ? 'White wins!' : 'Black wins!';
      setPatriciaMood('checkmate', 'Victory');
      $('patComment').textContent = winner + ' Another game finishes under the moonlight.';
      $('btnReplayFx').hidden = false;
      triggerEndFx('win', winner);
      playMateSound();
    } else if (withFx && !exploreMode && cls && cls.key === 'brilliant') {
      triggerMoveFx(lastUci, cls);
      playCustomSound('brilliant', playBrilliantSound);
    } else if (withFx && !exploreMode && cls && cls.key === 'blunder') {
      triggerMoveFx(lastUci, cls);
      playCustomSound('blunder', playBlunderSound);
    } else if (withFx && !exploreMode && cls && cls.key === 'mistake') {
      playCustomSound('mistake', () => playSlideSound(isCaptureMove));
    } else if (withFx && !exploreMode && cls && cls.key === 'inaccuracy') {
      playCustomSound('inaccuracy', () => playSlideSound(isCaptureMove));
    } else if (didMove) {
      stopCustomSound();
      playSlideSound(isCaptureMove);
    }
  }

  function highlightBest(uci) {
    if (!uci || uci.length < 4) return renderBoard(null, false);
    renderBoard({ from: C.sqFrom(uci.slice(0, 2)), to: C.sqFrom(uci.slice(2, 4)) }, false);
  }

  function updateEvalBar(ws) {
    const pct = ws ? F.evalPercent(ws) : 50;
    $('evalfill').style.height = pct + '%';
    const lbl = $('evalBarLabel');
    if (!ws) {
      lbl.textContent = '0.0';
      lbl.className = 'eval-bar-label';
      return;
    }
    lbl.textContent = ws.type === 'mate'
      ? (ws.value > 0 ? '+#' : '-#') + Math.abs(ws.value)
      : (ws.value >= 0 ? '+' : '-') + (Math.abs(ws.value) / 100).toFixed(1);
    lbl.className = pct >= 48 ? 'eval-bar-label' : 'eval-bar-label top';
  }

  /* ---------- Game Review Summary & Eval Graph ---------- */
  function renderClassSummary() {
    const grid = $('classGrid');
    grid.textContent = '';
    const counts = { w: {}, b: {} };
    const losses = { w: [], b: [] };
    const cpLosses = { w: [], b: [] };
    for (const k of CLASS_ORDER) { counts.w[k] = 0; counts.b[k] = 0; }

    for (let i = 1; i < positions.length; i++) {
      const cls = gameClass[i];
      if (!cls) continue;
      const side = C.parseFen(positions[i - 1].fen).turn;
      counts[side][cls.key]++;
      losses[side].push(cls.winLoss);
      cpLosses[side].push(cls.cpLoss);
    }

    const accW = F.accuracyFromWinLosses(losses.w);
    const accB = F.accuracyFromWinLosses(losses.b);
    $('accW').textContent = accW !== null ? accW.toFixed(1) + '%' : '–';
    $('accB').textContent = accB !== null ? accB.toFixed(1) + '%' : '–';
    if ($('ratingW')) {
      const rW = F.estimateGameRatingFromEngine(cpLosses.w, gameElos.w);
      $('ratingW').textContent = rW !== null ? String(rW) : '–';
      if (cpLosses.w.length) {
        const acplW = Math.round(cpLosses.w.reduce((a, b) => a + Math.min(600, b), 0) / cpLosses.w.length);
        $('ratingW').parentElement.title = 'Engine ACPL: ' + acplW + ' cp';
      }
    }
    if ($('ratingB')) {
      const rB = F.estimateGameRatingFromEngine(cpLosses.b, gameElos.b);
      $('ratingB').textContent = rB !== null ? String(rB) : '–';
      if (cpLosses.b.length) {
        const acplB = Math.round(cpLosses.b.reduce((a, b) => a + Math.min(600, b), 0) / cpLosses.b.length);
        $('ratingB').parentElement.title = 'Engine ACPL: ' + acplB + ' cp';
      }
    }

    for (const k of CLASS_ORDER) {
      const meta = F.MOVE_CLASSES[k];
      const row = document.createElement('div');
      row.className = 'rv-row';

      const cw = document.createElement('span');
      cw.className = 'rv-count w' + (counts.w[k] === 0 ? ' zero' : '');
      cw.textContent = String(counts.w[k]);

      const mid = document.createElement('span');
      mid.className = 'rv-mid';
      const dot = document.createElement('span');
      dot.className = 'rv-dot';
      dot.style.background = meta.color;
      dot.textContent = meta.symbol;
      const lbl = document.createElement('span');
      lbl.textContent = meta.label;
      mid.append(dot, lbl);

      const cb = document.createElement('span');
      cb.className = 'rv-count b' + (counts.b[k] === 0 ? ' zero' : '');
      cb.textContent = String(counts.b[k]);

      row.append(cw, mid, cb);
      grid.appendChild(row);
    }
  }

  function renderEvalGraph() {
    const line = $('graphLine');
    const fill = $('graphFill');
    const dots = $('graphDots');
    const curLine = $('graphCursor');
    dots.textContent = '';

    const valid = gameEvals.map((e, i) => (e ? i : -1)).filter((i) => i >= 0);
    if (valid.length < 2) {
      line.setAttribute('d', '');
      fill.setAttribute('d', '');
      curLine.setAttribute('hidden', '');
      $('graphHint').textContent = 'Run “Review game” to plot';
      return;
    }

    $('graphHint').textContent = 'Click any point to jump';
    const W = 480, H = 86;
    const denom = Math.max(1, positions.length - 1);
    const pts = [];
    for (const i of valid) {
      const x = (i / denom) * W;
      const pct = F.evalPercent(gameEvals[i]); // 100 = White winning
      const y = H - (pct / 100) * (H - 8) - 4;
      pts.push({ i, x, y });
    }
    const dLine = pts.map((p, idx) => (idx === 0 ? 'M' : 'L') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' ');
    const dFill = dLine + ' L' + pts[pts.length - 1].x.toFixed(1) + ' ' + (H / 2) + ' L' + pts[0].x.toFixed(1) + ' ' + (H / 2) + ' Z';
    line.setAttribute('d', dLine);
    fill.setAttribute('d', dFill);

    const ns = 'http://www.w3.org/2000/svg';
    for (const p of pts) {
      const cls = gameClass[p.i];
      if (!cls || (cls.key !== 'brilliant' && cls.key !== 'blunder' && cls.key !== 'mistake')) continue;
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', p.x.toFixed(1));
      c.setAttribute('cy', p.y.toFixed(1));
      c.setAttribute('r', cls.key === 'mistake' ? '2.8' : '4');
      c.setAttribute('fill', cls.color);
      dots.appendChild(c);
    }

    const cx = (cursor / denom) * W;
    curLine.setAttribute('x1', cx.toFixed(1));
    curLine.setAttribute('x2', cx.toFixed(1));
    curLine.removeAttribute('hidden');
  }

  /* ---------- move sheet ---------- */
  function renderMoves() {
    const box = $('moves');
    box.textContent = '';
    $('moveCount').textContent = Math.max(0, positions.length - 1) + ' plies';

    const makeMoveBtn = (i, label, extraCls) => {
      const btn = document.createElement('button');
      btn.className = 'mv-btn' + (i === cursor ? ' cur' : '') + (extraCls ? ' ' + extraCls : '');
      const sanSpan = document.createElement('span');
      sanSpan.textContent = label;
      btn.appendChild(sanSpan);

      const right = document.createElement('span');
      right.className = 'mv-right';
      const cls = i > 0 ? gameClass[i] : null;
      if (cls) {
        const chip = document.createElement('span');
        chip.className = 'mv-chip';
        chip.style.background = cls.color;
        chip.textContent = cls.symbol;
        chip.title = cls.label;
        right.appendChild(chip);
      }
      if (gameEvals[i]) {
        const ev = document.createElement('span');
        ev.className = 'mv-ev';
        ev.textContent = F.formatScore(gameEvals[i]);
        right.appendChild(ev);
      }
      btn.appendChild(right);
      btn.addEventListener('click', () => { stopAutoPlay(); goTo(i, true); });
      return btn;
    };

    if (positions.length > 1) box.appendChild(makeMoveBtn(0, 'Start position', 'mv-start'));

    let i = 1;
    while (i < positions.length) {
      const stBefore = C.parseFen(positions[i - 1].fen);
      const no = document.createElement('div');
      no.className = 'mv-no';
      no.textContent = stBefore.full + '.';
      box.appendChild(no);

      if (stBefore.turn === 'w') {
        box.appendChild(makeMoveBtn(i, positions[i].san));
        i++;
        if (i < positions.length) {
          box.appendChild(makeMoveBtn(i, positions[i].san));
          i++;
        } else {
          box.appendChild(document.createElement('div'));
        }
      } else {
        const spacer = document.createElement('div');
        spacer.className = 'small';
        spacer.textContent = '…';
        spacer.style.textAlign = 'center';
        box.appendChild(spacer);
        box.appendChild(makeMoveBtn(i, positions[i].san));
        i++;
      }
    }

    const activeBtn = box.querySelector('.mv-btn.cur');
    if (activeBtn) {
      const top = activeBtn.offsetTop - box.offsetTop;
      const bottom = top + activeBtn.offsetHeight;
      if (top < box.scrollTop) box.scrollTop = Math.max(0, top - 4);
      else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight + 4;
    }
  }

  /* ---------- auto-play ---------- */
  function autoPlayBtnIsPlaying() {
    const btn = $('btnAutoPlay');
    return Boolean(btn && btn.classList.contains('playing'));
  }

  function stopAutoPlay() {
    if (autoPlayTimer) {
      clearTimeout(autoPlayTimer);
      autoPlayTimer = null;
    }
    const btn = $('btnAutoPlay');
    if (btn) {
      btn.classList.remove('playing');
      btn.textContent = '▶ Play';
    }
  }

  function startAutoPlay() {
    if (running || gameRun) return;
    if (positions.length < 2) {
      say('Import a PGN or load a game first.', 'err');
      return;
    }
    if (cursor >= positions.length - 1) {
      goTo(0, false);
    }
    stopAutoPlay();
    const btn = $('btnAutoPlay');
    if (btn) {
      btn.classList.add('playing');
      btn.textContent = '⏸ Pause';
    }
    const stepNext = () => {
      if (cursor >= positions.length - 1) {
        stopAutoPlay();
        return;
      }
      goTo(cursor + 1, true);
      const st = C.parseFen(positions[cursor].fen);
      const status = C.gameStatus(st);
      const cls = cursor > 0 ? gameClass[cursor] : null;
      if (status === 'checkmate' || cursor >= positions.length - 1) {
        stopAutoPlay();
        return;
      }
      // Pause long enough for the full sound effect & animation to finish before continuing
      const isSpecial = Boolean(cls && AUTO_PAUSE_CLASSES.has(cls.key));
      if (isSpecial) {
        say(cls.label + ' (' + positions[cursor].san + ')', 'ok');
      }
      if (isSpecial && activeCustomAudio) {
        const audio = activeCustomAudio;
        let advanced = false;
        const advanceOnce = () => {
          if (advanced || !autoPlayBtnIsPlaying()) return;
          advanced = true;
          clearTimeout(autoPlayTimer);
          autoPlayTimer = setTimeout(stepNext, 350);
        };
        const knownMs = (Number.isFinite(audio.duration) && audio.duration > 0)
          ? Math.ceil(audio.duration * 1000) + 450
          : 5000;
        audio.addEventListener('ended', advanceOnce, { once: true });
        audio.addEventListener('error', advanceOnce, { once: true });
        autoPlayTimer = setTimeout(advanceOnce, Math.min(8000, Math.max(2200, knownMs)));
      } else {
        const delay = isSpecial ? (cls.key === 'brilliant' || cls.key === 'blunder' ? 2800 : 2200) : 680;
        autoPlayTimer = setTimeout(stepNext, delay);
      }
    };
    autoPlayTimer = setTimeout(stepNext, 680);
  }

  function toggleAutoPlay() {
    if (autoPlayTimer) stopAutoPlay();
    else startAutoPlay();
  }

  /* ---------- Chess.com / Lichess account loader ---------- */
  function acctSay(text, kind) {
    const el = $('acctMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'msg' + (kind ? ' ' + kind : '');
  }

  function loadSavedAccount() {
    try {
      const saved = JSON.parse(localStorage.getItem('resick-account') || '{}');
      if (saved.site && $('acctSite')) $('acctSite').value = saved.site;
      if (saved.user && $('acctUser')) $('acctUser').value = saved.user;
    } catch (_) { /* ignore */ }
  }

  function saveAccount(site, user) {
    try { localStorage.setItem('resick-account', JSON.stringify({ site, user })); } catch (_) { /* ignore */ }
  }

  function formatShortDate(ms) {
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    } catch (_) { return ''; }
  }

  function renderAccountGames(games, username) {
    const box = $('acctGames');
    box.textContent = '';
    const meLower = username.toLowerCase();
    for (const g of games) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'acct-game-btn';

      const main = document.createElement('div');
      main.className = 'acct-game-main';
      main.textContent = g.white + (g.whiteRating ? ' (' + g.whiteRating + ')' : '') + ' vs ' + g.black + (g.blackRating ? ' (' + g.blackRating + ')' : '');

      const meta = document.createElement('div');
      meta.className = 'acct-game-meta';
      const parts = [];
      if (g.speed) parts.push(g.speed);
      if (g.dateMs) parts.push(formatShortDate(g.dateMs));

      const resBadge = document.createElement('span');
      let outcome = '';
      if (g.result === '1-0') outcome = g.white.toLowerCase() === meLower ? 'win' : (g.black.toLowerCase() === meLower ? 'loss' : '');
      else if (g.result === '0-1') outcome = g.black.toLowerCase() === meLower ? 'win' : (g.white.toLowerCase() === meLower ? 'loss' : '');
      resBadge.className = 'acct-game-res' + (outcome ? ' ' + outcome : '');
      resBadge.textContent = g.result || '*';

      meta.textContent = parts.join(' · ') + ' ';
      meta.appendChild(resBadge);

      btn.append(main, meta);
      btn.addEventListener('click', () => {
        stopAutoPlay();
        flipped = g.black.toLowerCase() === meLower;
        $('pgnInput').value = g.pgn;
        importPgn(g.pgn);
        acctSay('Loaded (' + (flipped ? 'Black' : 'White') + ' POV): ' + g.white + ' vs ' + g.black, 'ok');
      });
      box.appendChild(btn);
    }
  }

  async function fetchChessComGames(username) {
    const u = encodeURIComponent(username.trim().toLowerCase());
    const archRes = await fetch('https://api.chess.com/pub/player/' + u + '/games/archives');
    if (archRes.status === 404) throw new Error('Chess.com user "' + username + '" not found.');
    if (!archRes.ok) throw new Error('Chess.com API error (' + archRes.status + ').');
    const archData = await archRes.json();
    const archives = Array.isArray(archData.archives) ? archData.archives : [];
    if (!archives.length) throw new Error('No games found for "' + username + '".');

    let collected = [];
    for (let i = archives.length - 1; i >= 0 && collected.length < 20; i--) {
      const gRes = await fetch(archives[i]);
      if (!gRes.ok) continue;
      const gData = await gRes.json();
      const list = Array.isArray(gData.games) ? gData.games : [];
      for (let j = list.length - 1; j >= 0 && collected.length < 20; j--) {
        const g = list[j];
        if (!g.pgn || (g.rules && g.rules !== 'chess')) continue;
        const wRes = g.white && g.white.result;
        const bRes = g.black && g.black.result;
        let result = '½-½';
        if (wRes === 'win') result = '1-0';
        else if (bRes === 'win') result = '0-1';
        collected.push({
          white: (g.white && g.white.username) || '?',
          black: (g.black && g.black.username) || '?',
          whiteRating: g.white && g.white.rating,
          blackRating: g.black && g.black.rating,
          speed: g.time_class || '',
          dateMs: g.end_time ? g.end_time * 1000 : 0,
          result,
          pgn: g.pgn,
        });
      }
    }
    return collected;
  }

  async function fetchLichessGames(username) {
    const u = encodeURIComponent(username.trim());
    const res = await fetch('https://lichess.org/api/games/user/' + u + '?max=20&pgnInJson=true&opening=false', {
      headers: { Accept: 'application/x-ndjson' },
    });
    if (res.status === 404) throw new Error('Lichess user "' + username + '" not found.');
    if (!res.ok) throw new Error('Lichess API error (' + res.status + ').');
    const text = await res.text();
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    const collected = [];
    for (const line of lines) {
      let g;
      try { g = JSON.parse(line); } catch (_) { continue; }
      if (!g.pgn || (g.variant && g.variant !== 'standard')) continue;
      let result = '½-½';
      if (g.winner === 'white') result = '1-0';
      else if (g.winner === 'black') result = '0-1';
      collected.push({
        white: (g.players && g.players.white && g.players.white.user && g.players.white.user.name) || 'Anon',
        black: (g.players && g.players.black && g.players.black.user && g.players.black.user.name) || 'Anon',
        whiteRating: g.players && g.players.white && g.players.white.rating,
        blackRating: g.players && g.players.black && g.players.black.rating,
        speed: g.speed || '',
        dateMs: g.lastMoveAt || g.createdAt || 0,
        result,
        pgn: g.pgn,
      });
    }
    return collected;
  }

  async function loadAccountGames() {
    const site = $('acctSite').value;
    const user = $('acctUser').value.trim();
    if (!user) {
      acctSay('Enter a username first.', 'err');
      return;
    }
    saveAccount(site, user);
    const btn = $('btnLoadGames');
    btn.disabled = true;
    acctSay('Fetching games from ' + (site === 'chess.com' ? 'Chess.com' : 'Lichess.org') + '…');
    $('acctGames').textContent = '';
    try {
      const games = site === 'chess.com'
        ? await fetchChessComGames(user)
        : await fetchLichessGames(user);
      if (!games.length) {
        acctSay('No standard chess games found for "' + user + '".', 'err');
        return;
      }
      renderAccountGames(games, user);
      acctSay('Loaded ' + games.length + ' recent games — click any game to analyse.', 'ok');
    } catch (err) {
      acctSay(err && err.message ? err.message : String(err), 'err');
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------- navigation ---------- */
  function goTo(i, triggerFx = true) {
    if (exploreMode) {
      exploreMode = false;
      exploreStack = [];
      exploreCursor = 0;
      if ($('btnBackToGame')) $('btnBackToGame').hidden = true;
    }
    clearSelection();
    i = clamp(i, 0, positions.length - 1);
    cursor = i;
    lastLiveArrows = [];
    lastBest = gameBest[cursor] || null;
    clearResult();

    const ws = gameEvals[cursor] || null;
    if (ws) {
      $('evalTxt').textContent = F.formatScore(ws);
      updateEvalBar(ws);
    }
    const cls = cursor > 0 ? gameClass[cursor] : null;
    const isErrorMove = cls && (cls.key === 'inaccuracy' || cls.key === 'mistake' || cls.key === 'blunder');
    if (isErrorMove && gameBestSan[cursor - 1]) {
      $('best').textContent = gameBestSan[cursor - 1] + (gameBest[cursor - 1] ? ' (' + gameBest[cursor - 1] + ')' : '');
      const kEl = $('best').previousElementSibling;
      if (kEl) kEl.textContent = 'Should play';
    } else {
      const kEl = $('best').previousElementSibling;
      if (kEl) kEl.textContent = 'Best move';
      if (gameBestSan[cursor]) {
        $('best').textContent = gameBestSan[cursor] + (gameBest[cursor] ? ' (' + gameBest[cursor] + ')' : '');
      }
    }
    updatePatriciaPanel(cls, positions[cursor].san, cursor > 0 ? gameBestSan[cursor - 1] : null);
    renderBoard(null, triggerFx);
    renderMoves();
    renderEvalGraph();

    if (running && $('follow').checked && !gameRun) restartAnalysis();
  }

  function clearResult() {
    $('best').textContent = '–';
    $('evalTxt').textContent = '–';
    $('stats').textContent = '';
    $('pvs').textContent = '';
    updateEvalBar(null);
  }

  function resetReviewData() {
    gameEvals = [];
    gameBest = [];
    gameBestSan = [];
    gameClass = [];
    renderClassSummary();
    renderEvalGraph();
  }

  /* ---------- input ---------- */
  function setFen() {
    try {
      const raw = $('fenInput').value.trim();
      const st = C.parseFen(raw);
      if (/[A-Ha-h]/.test(st.castle) && !settings.UCI_Chess960) {
        throw new Error('This FEN uses Chess960 castling notation; enable UCI_Chess960 in Engine Configuration first.');
      }
      stopAll().then(() => {
        positions = [{ fen: C.toFen(st), san: null, uci: null }];
        gameResult = '*';
        gameElos = { w: null, b: null };
        resetReviewData();
        $('gameSelect').hidden = true;
        goTo(0, false);
        say('Position set.', 'ok');
      });
    } catch (e) { say('Invalid FEN: ' + e.message, 'err'); }
  }

  let parsedGames = [];
  function importPgn(text) {
    try {
      parsedGames = C.splitPgnGames(text);
      if (!parsedGames.length) throw new Error('No PGN game found');
      const sel = $('gameSelect'); sel.textContent = '';
      parsedGames.forEach((g, i) => {
        const o = document.createElement('option'); o.value = i;
        o.textContent = (i + 1) + '. ' + (g.headers.White || '?') + ' – ' + (g.headers.Black || '?') + (g.headers.Result ? ' (' + g.headers.Result + ')' : '');
        sel.appendChild(o);
      });
      sel.hidden = parsedGames.length < 2; sel.value = '0';
      loadGame(0);
    } catch (e) { say('PGN error: ' + e.message, 'err'); }
  }

  function loadGame(i) {
    try {
      const g = C.replayGame(parsedGames[i]);
      const hdr = (parsedGames[i] && parsedGames[i].headers) || {};
      const connectedUser = ($('acctUser') && $('acctUser').value.trim().toLowerCase()) || '';
      if (connectedUser && hdr.Black && String(hdr.Black).toLowerCase() === connectedUser) {
        flipped = true;
      } else if (connectedUser && hdr.White && String(hdr.White).toLowerCase() === connectedUser) {
        flipped = false;
      }
      const wElo = Number(hdr.WhiteElo);
      const bElo = Number(hdr.BlackElo);
      gameElos = {
        w: Number.isFinite(wElo) && wElo > 0 ? wElo : null,
        b: Number.isFinite(bElo) && bElo > 0 ? bElo : null,
      };
      stopAutoPlay();
      stopAll().then(() => {
        positions = [{ fen: g.startFen, san: null, uci: null }].concat(g.plies.map((p) => ({ fen: p.fen, san: p.san, uci: p.uci })));
        gameResult = g.result || '*';
        resetReviewData();
        goTo(0, false);
        say(g.error ? 'Imported ' + g.plies.length + ' plies; stopped at: ' + g.error : 'Imported ' + g.plies.length + ' plies — starting review…', g.error ? 'err' : 'ok');
        if (positions.length >= 2) analyseGame();
      });
    } catch (e) { say('PGN error: ' + e.message, 'err'); }
  }

  /* ---------- analysis ---------- */
  function limit() {
    const m = $('mode').value;
    if (m === 'depth') return { depth: clamp(+$('depth').value || 10, 1, 40) };
    if (m === 'time') return { movetime: Math.round(clamp(+$('seconds').value || 0.5, 0.08, 600) * 1000) };
    return { infinite: true };
  }
  function reviewPreset() {
    const p = ($('reviewSpeed') && $('reviewSpeed').value) || 'turbo';
    if (p === 'fast') return { movetime: 250, multiPv: 1, label: 'Fast' };
    if (p === 'balanced') return { movetime: 500, multiPv: 2, label: 'Balanced' };
    if (p === 'deep') return { movetime: 1200, multiPv: 2, label: 'Deep' };
    return { movetime: 120, multiPv: 1, label: 'Turbo' };
  }
  function setRunning(r) {
    running = r;
    if (r) stopAutoPlay();
    $('btnStartA').disabled = r;
    $('btnStopA').disabled = !r;
    $('btnGame').disabled = r;
    if ($('btnAutoPlay')) $('btnAutoPlay').disabled = r;
  }

  function showInfo(state, byPv) {
    const ol = $('pvs'); ol.textContent = '';
    const keys = Object.keys(byPv).map(Number).sort((a, b) => a - b);
    for (const k of keys) {
      const info = byPv[k];
      const ws = F.whiteScore(info.score, state.turn);
      const li = document.createElement('li');
      const sc = document.createElement('span'); sc.className = 'sc mono'; sc.textContent = F.formatScore(ws);
      const mv = document.createElement('span'); mv.className = 'mono'; mv.textContent = ' ' + F.pvToSan(C, state, info.pv, 12);
      const dp = document.createElement('span'); dp.className = 'small'; dp.textContent = '  d' + info.depth;
      li.append(sc, mv, dp);
      ol.appendChild(li);
    }
    const top = byPv[1];
    if (!top) return;
    lastLiveArrows = keys
      .map((k) => (byPv[k] && byPv[k].pv && byPv[k].pv[0] ? { uci: byPv[k].pv[0] } : null))
      .filter(Boolean)
      .slice(0, 3);
    const ws = F.whiteScore(top.score, state.turn);
    $('evalTxt').textContent = F.formatScore(ws);
    updateEvalBar(ws);
    const m = C.findMoveByUci(state, top.pv[0]);
    $('best').textContent = m ? C.moveToSan(state, m) + ' (' + top.pv[0] + ')' : top.pv[0];
    $('stats').textContent = 'depth ' + top.depth + '/' + (top.seldepth || '?') + ' · ' + (top.nodes || 0).toLocaleString() + ' nodes · ' + Math.round((top.nps || 0) / 1000) + ' knps · ' + ((top.time || 0) / 1000).toFixed(1) + ' s';
    lastBest = top.pv[0];
    highlightBest(lastBest);
  }

  async function startAnalysis() {
    if (running) return;
    const fen = positions[cursor].fen, st = C.parseFen(fen), status = C.gameStatus(st);
    if (status === 'checkmate' || status === 'stalemate') {
      clearResult();
      $('best').textContent = status === 'checkmate' ? 'Checkmate' : 'Stalemate';
      say('Game is over in this position — nothing to analyse.');
      return;
    }
    const my = ++runToken; setRunning(true); say('');
    try {
      const r = await engine.analyse({ fen }, limit(), (_info, byPv) => {
        if (my === runToken) showInfo(st, byPv);
      });
      if (my === runToken && r.bestmove && !r.aborted) {
        showInfo(st, r.lines);
        if (r.lines[1]) {
          lastBest = r.bestmove;
          highlightBest(r.bestmove);
        }
      }
    } catch (e) {
      say('Engine error: ' + e.message + hint(e.message), 'err');
    } finally {
      if (my === runToken) setRunning(false);
    }
  }
  const hint = (m) => /patricia\.js|Failed to|importScripts|load/i.test(m) ? ' — build engine/patricia.js + engine/patricia.wasm first.' : '';

  async function stopAnalysis() { runToken++; gameRun = false; await engine.stop(); setRunning(false); }
  async function stopAll() { if (running || gameRun) await stopAnalysis(); }
  async function restartAnalysis() { await stopAnalysis(); startAnalysis(); }

  async function analyseGame() {
    if (running || positions.length < 2) {
      if (positions.length < 2) say('Import a PGN first to run Game Review.', 'err');
      return;
    }
    const preset = reviewPreset();
    const lim = { movetime: preset.movetime };
    const t0 = performance.now();
    gameRun = true;
    setRunning(true);
    resetReviewData();
    const my = ++runToken;
    const progWrap = $('reviewProgress');
    const progBar = $('reviewProgressBar');
    progWrap.hidden = false;
    progBar.style.width = '0%';
    setPatriciaMood('thinking', 'Reviewing…');
    $('patComment').textContent = 'Scanning every move (' + preset.label + ' mode)…';

    const prevMultiPv = settings.MultiPV || 1;
    const tempMultiPv = preset.multiPv;
    const secondBestCp = [];

    try {
      if (tempMultiPv !== prevMultiPv) {
        await engine.configure({ MultiPV: tempMultiPv });
      }

      let lastUiUpdate = 0;
      for (let i = 0; i < positions.length && gameRun && my === runToken; i++) {
        const st = C.parseFen(positions[i].fen);
        const status = C.gameStatus(st);
        if (status === 'checkmate') {
          gameEvals[i] = { type: 'mate', value: st.turn === 'w' ? -1 : 1 };
        } else if (status === 'stalemate') {
          gameEvals[i] = { type: 'cp', value: 0 };
        } else {
          const r = await engine.analyse({ fen: positions[i].fen }, lim);
          if (!gameRun || my !== runToken) break;
          if (r.lines && r.lines[1]) {
            gameEvals[i] = F.whiteScore(r.lines[1].score, st.turn);
            const bestMove = r.bestmove || (r.lines[1].pv && r.lines[1].pv[0]) || null;
            gameBest[i] = bestMove;
            const bm = bestMove ? C.findMoveByUci(st, bestMove) : null;
            gameBestSan[i] = bm ? C.moveToSan(st, bm) : bestMove;
          }
          if (r.lines && r.lines[2]) {
            const ws2 = F.whiteScore(r.lines[2].score, st.turn);
            secondBestCp[i] = F.scoreForSide(ws2, st.turn);
          }
        }

        if (i >= 1 && gameEvals[i - 1] && gameEvals[i]) {
          const stBefore = C.parseFen(positions[i - 1].fen);
          gameClass[i] = F.classifyMove({
            evalBefore: gameEvals[i - 1],
            evalAfter: gameEvals[i],
            turn: stBefore.turn,
            playedUci: positions[i].uci,
            bestUci: gameBest[i - 1],
            secondBestCp: secondBestCp[i - 1] !== undefined ? secondBestCp[i - 1] : null,
            C,
            stBefore,
          });
        }

        const now = performance.now();
        const pct = Math.round(((i + 1) / positions.length) * 100);
        progBar.style.width = pct + '%';
        if (now - lastUiUpdate > 160 || i === positions.length - 1) {
          lastUiUpdate = now;
          say('Reviewing ' + (i + 1) + '/' + positions.length + ' (' + pct + '%)');
          renderMoves();
          renderClassSummary();
          renderEvalGraph();
        }
      }

      if (gameRun && my === runToken) {
        const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
        say('Review complete in ' + elapsed + 's! Step through moves to see Resick’s reactions.', 'ok');
        goTo(cursor, true);
      }
    } catch (e) {
      say('Engine error: ' + e.message + hint(e.message), 'err');
    } finally {
      if (tempMultiPv !== prevMultiPv) {
        engine.configure({ MultiPV: prevMultiPv }).catch(() => {});
      }
      if (my === runToken) {
        gameRun = false;
        setRunning(false);
      }
      setTimeout(() => { if (!gameRun) progWrap.hidden = true; }, 600);
      renderMoves();
      renderClassSummary();
      renderEvalGraph();
    }
  }

  /* ---------- wiring ---------- */
  function wire() {
    $('btnSetFen').addEventListener('click', setFen);
    $('fenInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') setFen(); });
    $('btnReset').addEventListener('click', () => { $('fenInput').value = C.START_FEN; setFen(); });
    $('btnImport').addEventListener('click', () => importPgn($('pgnInput').value));
    $('pgnFile').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (f) { const t = await f.text(); $('pgnInput').value = t; importPgn(t); }
    });
    $('gameSelect').addEventListener('change', (e) => loadGame(+e.target.value));
    $('btnStartA').addEventListener('click', startAnalysis);
    $('btnStopA').addEventListener('click', stopAnalysis);
    $('btnGame').addEventListener('click', analyseGame);
    $('btnUnload').addEventListener('click', async () => {
      await stopAnalysis();
      await engine.unload();
      setPatriciaMood('idle', 'Resting');
      say('Engine unloaded; it will wake up on demand.');
    });
    if ($('btnBackToGame')) $('btnBackToGame').addEventListener('click', () => exitExploreMode(true));
    $('btnStart').addEventListener('click', () => { stopAutoPlay(); goTo(0, false); });
    $('btnPrev').addEventListener('click', () => {
      stopAutoPlay();
      if (exploreMode) {
        if (exploreCursor > 0) {
          exploreCursor--;
          clearSelection();
          renderBoard(null, false);
        } else {
          exitExploreMode(true);
        }
        return;
      }
      goTo(cursor - 1, true);
    });
    $('btnNext').addEventListener('click', () => {
      stopAutoPlay();
      if (exploreMode) {
        if (exploreCursor + 1 < exploreStack.length) {
          exploreCursor++;
          clearSelection();
          renderBoard(null, false);
        }
        return;
      }
      goTo(cursor + 1, true);
    });
    $('btnEnd').addEventListener('click', () => { stopAutoPlay(); goTo(positions.length - 1, true); });
    if ($('btnAutoPlay')) $('btnAutoPlay').addEventListener('click', toggleAutoPlay);
    if ($('btnLoadGames')) $('btnLoadGames').addEventListener('click', loadAccountGames);
    if ($('acctUser')) $('acctUser').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadAccountGames(); });
    $('btnFlip').addEventListener('click', () => { flipped = !flipped; renderBoard(null, false); });
    $('btnReplayFx').addEventListener('click', () => {
      const st = C.parseFen(positions[cursor].fen);
      const status = C.gameStatus(st);
      const isFinalWin = cursor > 0 && cursor === positions.length - 1 && (gameResult === '1-0' || gameResult === '0-1');
      if (status === 'checkmate') {
        const winner = st.turn === 'w' ? 'Black wins by checkmate' : 'White wins by checkmate';
        setPatriciaMood('checkmate', 'Checkmate');
        triggerEndFx('checkmate', winner);
        playMateSound();
        return;
      }
      if (isFinalWin) {
        const winner = gameResult === '1-0' ? 'White wins!' : 'Black wins!';
        setPatriciaMood('checkmate', 'Victory');
        triggerEndFx('win', winner);
        playMateSound();
        return;
      }
      const cls = cursor > 0 ? gameClass[cursor] : null;
      if (cls) {
        triggerMoveFx(positions[cursor].uci, cls);
        setPatriciaMood(cls.mood, cls.label);
        if (cls.key === 'brilliant') playCustomSound('brilliant', playBrilliantSound);
        else if (cls.key === 'blunder') playCustomSound('blunder', playBlunderSound);
        else if (cls.key === 'mistake') playCustomSound('mistake');
        else if (cls.key === 'inaccuracy') playCustomSound('inaccuracy');
      }
    });
    $('evalGraph').addEventListener('click', (e) => {
      if (positions.length < 2) return;
      stopAutoPlay();
      const rect = e.currentTarget.getBoundingClientRect();
      const ratio = clamp((e.clientX - rect.left) / rect.width, 0, 1);
      goTo(Math.round(ratio * (positions.length - 1)), true);
    });
    $('mode').addEventListener('change', () => {
      const m = $('mode').value;
      $('depthLbl').hidden = m !== 'depth';
      $('timeLbl').hidden = m !== 'time';
    });
    document.addEventListener('keydown', (e) => {
      if (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(e.target.tagName)) return;
      if (e.key === 'ArrowLeft') { stopAutoPlay(); goTo(cursor - 1, true); }
      else if (e.key === 'ArrowRight') { stopAutoPlay(); goTo(cursor + 1, true); }
      else if (e.key === 'Home') { stopAutoPlay(); goTo(0, false); }
      else if (e.key === 'End') { stopAutoPlay(); goTo(positions.length - 1, true); }
      else if (e.key === ' ') { e.preventDefault(); toggleAutoPlay(); }
    });
    window.addEventListener('pagehide', () => { stopAutoPlay(); engine.unload(); });
  }

  setStatus('idle');
  loadSavedAccount();
  initSettingsUi();
  wire();
  renderClassSummary();
  renderBoard(null, false);
  renderMoves();
  renderEvalGraph();
})();

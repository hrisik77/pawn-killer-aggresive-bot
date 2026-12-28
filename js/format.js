/* Pure display & move-classification helpers. */
(function (root) {
  'use strict';

  const PIECE_VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

  const MOVE_CLASSES = {
    brilliant:  { key: 'brilliant',  label: 'Brilliant',  symbol: '!!', color: '#1bada6', bg: 'rgba(27, 173, 166, 0.18)',  mood: 'brilliant' },
    great:      { key: 'great',      label: 'Great',      symbol: '!',  color: '#5c8bb0', bg: 'rgba(92, 139, 176, 0.18)',  mood: 'great' },
    best:       { key: 'best',       label: 'Best',       symbol: '★',  color: '#81b64c', bg: 'rgba(129, 182, 76, 0.18)',  mood: 'best' },
    good:       { key: 'good',       label: 'Good',       symbol: '✓',  color: '#95b96f', bg: 'rgba(149, 185, 111, 0.15)', mood: 'good' },
    inaccuracy: { key: 'inaccuracy', label: 'Inaccuracy', symbol: '?!', color: '#f7c631', bg: 'rgba(247, 198, 49, 0.18)',  mood: 'inaccuracy' },
    mistake:    { key: 'mistake',    label: 'Mistake',    symbol: '?',  color: '#e6912c', bg: 'rgba(230, 145, 44, 0.18)',  mood: 'mistake' },
    blunder:    { key: 'blunder',    label: 'Blunder',    symbol: '??', color: '#fa412d', bg: 'rgba(250, 65, 45, 0.20)',   mood: 'blunder' },
  };

  /** UCI score is from the side to move; convert to White's perspective. */
  function whiteScore(score, turn) {
    const sign = turn === 'w' ? 1 : -1;
    return { type: score.type, value: score.value * sign, bound: score.bound };
  }

  /** Score from a specific side's perspective ('w' or 'b') in centipawns (mate mapped to ±10000). */
  function scoreForSide(ws, side) {
    if (!ws) return 0;
    const sign = side === 'w' ? 1 : -1;
    const v = ws.value * sign;
    if (ws.type === 'mate') {
      if (v > 0) return 10000 - Math.min(999, Math.abs(v) * 10);
      return -10000 + Math.min(999, Math.abs(v) * 10);
    }
    return v;
  }

  /** Expected win percentage [0..100] from a side-relative centipawn/mate score. */
  function winProb(ws, side) {
    if (!ws) return 50;
    const sign = side === 'w' ? 1 : -1;
    const v = ws.value * sign;
    if (ws.type === 'mate') return v > 0 ? 100 : 0;
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * v)) - 1);
  }

  function formatScore(ws) {
    if (!ws) return '–';
    let s;
    if (ws.type === 'mate') s = (ws.value > 0 ? '+' : '-') + '#' + Math.abs(ws.value);
    else s = (ws.value >= 0 ? '+' : '-') + (Math.abs(ws.value) / 100).toFixed(2);
    if (ws.bound === 'lowerbound') s += '↑'; else if (ws.bound === 'upperbound') s += '↓';
    return s;
  }

  /** 0..100 (% of bar filled for White) */
  function evalPercent(ws) {
    if (!ws) return 50;
    if (ws.type === 'mate') return ws.value > 0 ? 100 : 0;
    return 100 / (1 + Math.exp(-ws.value / 400));
  }

  /** Convert a UCI PV to SAN from a parsed state; falls back to raw UCI if a move cannot be mapped. */
  function pvToSan(C, state, pv, max) {
    const out = []; let st = state;
    if (!pv || !pv.length) return '';
    for (const u of pv.slice(0, max || 12)) {
      const m = C.findMoveByUci(st, u);
      if (!m) { out.push(u); break; }
      let san = C.moveToSan(st, m);
      if (st.turn === 'w') san = st.full + '. ' + san;
      else if (!out.length) san = st.full + '... ' + san;
      out.push(san); st = C.applyMove(st, m);
    }
    return out.join(' ');
  }

  /** Material count for a side ('w' or 'b') on a parsed ChessLib state. */
  function materialOf(st, side) {
    let total = 0;
    for (let s = 0; s < 128; s++) {
      if (s & 0x88) { s += 7; continue; }
      const p = st.b[s];
      if (!p) continue;
      const isW = p === p.toUpperCase();
      if ((side === 'w' && isW) || (side === 'b' && !isW)) {
        total += PIECE_VAL[p.toLowerCase()] || 0;
      }
    }
    return total;
  }

  /** Detects whether a played move offers a genuine piece sacrifice (non-pawn piece left en prise or traded down). */
  function isSacrifice(C, stBefore, moveUci) {
    if (!C || !stBefore || !moveUci) return false;
    try {
      const m = C.findMoveByUci(stBefore, moveUci);
      if (!m) return false;
      const movedType = m.piece.toLowerCase();
      const movedVal = PIECE_VAL[movedType] || 0;
      if (movedVal < 3) return false; // ignore pawn moves/sacs for brilliant badge

      const capVal = m.captured ? (PIECE_VAL[m.captured.toLowerCase()] || 0) : 0;
      const stAfter = C.applyMove(stBefore, m);
      const replies = C.legalMoves(stAfter);
      // Can the opponent immediately win material on the destination square or capture a bigger hanging piece?
      const recaps = replies.filter((r) => r.to === m.to);
      if (recaps.length > 0 && capVal < movedVal) {
        const minAttacker = Math.min(...recaps.map((r) => {
          const k = r.piece.toLowerCase();
          return Object.prototype.hasOwnProperty.call(PIECE_VAL, k) ? PIECE_VAL[k] : 99;
        }));
        // Offered a piece that can be captured by the king or a lesser piece, or into a losing exchange
        if (minAttacker < movedVal || capVal === 0) return true;
      }
      // Or left another minor/major piece en prise for a tactic
      const oppMatBefore = materialOf(stBefore, stAfter.turn);
      const myMatBefore = materialOf(stBefore, stBefore.turn);
      const myMatAfter = materialOf(stAfter, stBefore.turn);
      if (myMatAfter <= myMatBefore - 2 && oppMatBefore === materialOf(stAfter, stAfter.turn)) {
        return true;
      }
    } catch (_) { /* ignore */ }
    return false;
  }

  /**
   * Classify a move given white-perspective evals before and after.
   * Returns { key, label, symbol, color, bg, mood, cpLoss, winLoss, isBest, isSac }
   */
  function classifyMove(opts) {
    const {
      evalBefore,
      evalAfter,
      turn,
      playedUci,
      bestUci,
      secondBestCp,
      C,
      stBefore,
    } = opts;

    const mover = turn; // 'w' or 'b'
    const beforeWp = winProb(evalBefore, mover);
    const afterWp = winProb(evalAfter, mover);
    const winLoss = Math.max(0, beforeWp - afterWp);

    const beforeCp = scoreForSide(evalBefore, mover);
    const afterCp = scoreForSide(evalAfter, mover);
    const cpLoss = Math.max(0, beforeCp - afterCp);
    const isBest = Boolean(bestUci && playedUci && playedUci === bestUci);
    const isSac = isSacrifice(C, stBefore, playedUci);

    const missedMate = evalBefore && evalBefore.type === 'mate' && (mover === 'w' ? evalBefore.value > 0 : evalBefore.value < 0)
      && !(evalAfter && evalAfter.type === 'mate' && (mover === 'w' ? evalAfter.value > 0 : evalAfter.value < 0));
    const allowedMate = evalAfter && evalAfter.type === 'mate' && (mover === 'w' ? evalAfter.value < 0 : evalAfter.value > 0)
      && !(evalBefore && evalBefore.type === 'mate' && (mover === 'w' ? evalBefore.value < 0 : evalBefore.value > 0));

    let cls = MOVE_CLASSES.good;

    if (allowedMate || (missedMate && afterCp < 300) || (winLoss >= 18 && cpLoss >= 180) || (cpLoss >= 280 && beforeCp < 600)) {
      cls = MOVE_CLASSES.blunder;
    } else if (winLoss >= 9.5 || (cpLoss >= 130 && beforeCp < 700)) {
      cls = MOVE_CLASSES.mistake;
    } else if (winLoss >= 4.8 || (cpLoss >= 55 && beforeCp < 800)) {
      cls = MOVE_CLASSES.inaccuracy;
    } else if (isSac && (isBest || (cpLoss <= 25 && winLoss <= 2.5)) && afterCp >= -120 && beforeCp <= 650) {
      cls = MOVE_CLASSES.brilliant;
    } else if (
      isBest &&
      secondBestCp !== null &&
      secondBestCp !== undefined &&
      (beforeCp - secondBestCp >= 110) &&
      afterCp >= -150
    ) {
      cls = MOVE_CLASSES.great;
    } else if (isBest || (cpLoss <= 12 && winLoss <= 1.0)) {
      cls = MOVE_CLASSES.best;
    } else {
      cls = MOVE_CLASSES.good;
    }

    return Object.assign({}, cls, {
      cpLoss: Math.round(cpLoss),
      winLoss: Math.round(winLoss * 10) / 10,
      isBest,
      isSac,
      beforeWp: Math.round(beforeWp * 10) / 10,
      afterWp: Math.round(afterWp * 10) / 10,
    });
  }

  /** Compute Lichess-style accuracy % from an array of winLoss values (0..100). */
  function accuracyFromWinLosses(losses) {
    if (!losses || !losses.length) return null;
    const perMove = losses.map((wl) => {
      const acc = 103.1668 * Math.exp(-0.04354 * Math.max(0, wl)) - 3.1669;
      return Math.max(0, Math.min(100, acc));
    });
    const avg = perMove.reduce((a, b) => a + b, 0) / perMove.length;
    return Math.round(avg * 10) / 10;
  }

  /**
   * Engine-driven Game Rating derived from actual centipawn loss (ACPL) across
   * the bot's evaluated moves, optionally anchored to PGN player rating (elo).
   * Returns an Elo integer rounded to nearest 50, or null if no moves evaluated.
   */
  function estimateGameRatingFromEngine(cpLosses, pgnElo) {
    if (!cpLosses || !cpLosses.length) return null;
    // Cap extreme mate/blunder swings at 600 cp per move so one forced mate doesn't break the average
    const capped = cpLosses.map((c) => Math.max(0, Math.min(600, c || 0)));
    const acpl = capped.reduce((a, b) => a + b, 0) / capped.length;

    // Empirically calibrated ACPL -> Elo performance curve (log-exponential fit)
    let engineElo = 3100 * Math.exp(-0.0112 * acpl);
    engineElo = Math.max(400, Math.min(2850, engineElo));

    // Anchor modestly to PGN Elo when available (just like Chess.com Game Review)
    const hasPgn = Number.isFinite(pgnElo) && pgnElo >= 200 && pgnElo <= 3500;
    const blended = hasPgn ? (engineElo * 0.65 + pgnElo * 0.35) : engineElo;
    return Math.max(400, Math.min(2850, Math.round(blended / 50) * 50));
  }

  /** Backward-compatible helper using accuracy if cpLosses aren't passed. */
  function estimateGameRating(acc, blunderCount, mistakeCount) {
    if (acc === null || acc === undefined || !Number.isFinite(acc)) return null;
    const approxAcpl = Math.max(0, (100 - acc) * 2.1) + (blunderCount || 0) * 6 + (mistakeCount || 0) * 2;
    return estimateGameRatingFromEngine([approxAcpl]);
  }

  /** Generate Mittens-inspired eerie, deadpan, cute-but-menacing commentary for a move classification. */
  function patriciaComment(cls, san, bestSan) {
    if (!cls) return 'Meow... I mean, hello. I like chess. Do you want to play a game? I love to play.';
    const m = san || 'that move';
    const b = bestSan && bestSan !== san ? ' I would have played ' + bestSan + '... hehe.' : '';
    const pick = (arr) => arr[Math.abs(String(m).split('').reduce((a, c) => a + c.charCodeAt(0), 0)) % arr.length];
    switch (cls.key) {
      case 'brilliant':
        return pick([
          'Hehe... ' + m + '. Oh! A sacrifice. How wonderfully chaotic. I like you.',
          'Meow... ' + m + ' is brilliant. Even I felt a little chill in my whiskers.',
          'Ohhh... ' + m + '. You broke the rules politely. Very clever, little pawn.',
        ]);
      case 'great':
        return pick([
          'Hehe... ' + m + '. The only move that saves you. For now.',
          'Ooh, sharp little claws! ' + m + ' keeps the game alive.',
          'Interesting... you actually found ' + m + '. I noticed.',
        ]);
      case 'best':
        return pick([
          'Good kitty. ' + m + ' is the best move. Almost like me.',
          'Hehe... ' + m + '. Purr-fectly accurate.',
          'I would have played ' + m + ' too. We think alike... scary, right?',
        ]);
      case 'good':
        return pick([
          'Meow... ' + m + ' is fine. Safe. Quiet. A little boring, maybe.' + (cls.cpLoss >= 25 && b ? b : ''),
          'Not bad at all. ' + m + ' keeps your pieces on the board. For now.' + (cls.cpLoss >= 25 && b ? b : ''),
        ]);
      case 'inaccuracy':
        return pick([
          'Hehe... ' + m + '? Are you sure about that one?' + b,
          'Oopsie... a tiny slip with ' + m + '. I definitely did not notice.' + b,
        ]);
      case 'mistake':
        return pick([
          'Oh dear... ' + m + '. You gave me a nice little present.' + b,
          'Meow... I love it when people play ' + m + '. So generous.' + b,
        ]);
      case 'blunder':
        return pick([
          'Hahahaha... ' + m + '!! Oh, thank you. Thank you so much. I will cherish this blunder.' + b,
          'Meow... ' + m + ' is a disaster. Do you feel that? That is the sound of checkmate getting closer.' + b,
          'Hehe... oh no. ' + m + '. Did you drop your pieces? Because I am taking them.' + b,
        ]);
      default:
        return 'Hehe... I am watching every single square.';
    }
  }

  const api = {
    MOVE_CLASSES,
    whiteScore,
    scoreForSide,
    winProb,
    formatScore,
    evalPercent,
    pvToSan,
    materialOf,
    isSacrifice,
    classifyMove,
    accuracyFromWinLosses,
    estimateGameRating,
    estimateGameRatingFromEngine,
    patriciaComment,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Fmt = api;
})(typeof self !== 'undefined' ? self : this);

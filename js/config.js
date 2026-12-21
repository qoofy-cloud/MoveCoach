// MoveCoach configuration.
// Every threshold used to classify moves, detect phases and write explanations lives here,
// so the behaviour of the tool is documented in one place (see also README.md).

export const CONFIG = {
  // ---------------------------------------------------------------------------
  // Move classification
  // ---------------------------------------------------------------------------
  // A move is judged by how much "win chance" the player gave up compared with the
  // engine's best move, measured in percentage points (0-100) from the mover's point of view.
  // Example: 60% win chance before the move, 45% after -> loss of 15 points.
  //
  //   loss <= best         -> "best"        (engine's first choice, or equal within noise)
  //   loss <= excellent    -> "excellent"
  //   loss <= good         -> "good"
  //   loss <= inaccuracy   -> "inaccuracy"
  //   loss <= mistake      -> "mistake"
  //   loss  > mistake      -> "blunder"
  //
  // Why win chance instead of raw centipawns? Losing 1 pawn when you are +8 hardly matters,
  // while losing 1 pawn from an equal position does. The sigmoid below captures that.
  classification: {
    best: 0.2, // the engine's own move always counts as best
    excellent: 2,
    good: 5,
    inaccuracy: 10,
    mistake: 20,
  },

  // Extra labels layered on top of the loss thresholds (all win-chance values are 0-100, mover's view).
  special: {
    // Brilliant: a (near-)best move that newly offers at least this much material.
    brilliant: { maxLoss: 2, minSacrifice: 2, minWinAfter: 45, maxWinBefore: 97 },
    // Great: the best move, where the second-best move is at least `minGap` points worse.
    great: { minGap: 20, minWinBefore: 10, maxWinBefore: 97, minWinAfter: 35 },
    // Miss: the opponent just erred, giving a winning chance, and this move let it go.
    miss: { minWinBefore: 65, maxWinAfter: 65 },
  },

  // Estimated game rating: straight lines between [accuracy, rating] points. A rough heuristic.
  rating: {
    points: [[30, 100], [50, 400], [60, 700], [70, 1000], [75, 1200], [80, 1450], [85, 1750], [90, 2100], [94, 2400], [97, 2650], [100, 2900]],
    minMoves: 10,
    // When the player's real rating is known, the estimate starts there and moves by perPoint for
    // each accuracy point above or below what is typical: typicalBase + rating / typicalPer.
    typicalBase: 65,
    typicalPer: 100,
    perPoint: 15,
    maxShift: 400,
    roundTo: 50,
  },

  // Win chance (%) = 50 + 50 * (2 / (1 + exp(-k * cp)) - 1), cp clamped to +/- clampCp.
  // k = 0.00368208 is the logistic fit published by the Lichess project.
  winChance: {
    k: 0.00368208,
    clampCp: 1500,
    // A forced mate is treated as this many centipawns for the side that delivers it.
    mateCp: 1500,
  },

  // Per-move accuracy (0-100) = a * exp(b * lossPoints) + c, clamped. Same published fit.
  // A side's accuracy is the plain average of its per-move accuracies.
  accuracy: { a: 103.1668, b: -0.04354, c: -3.1669 },

  // ---------------------------------------------------------------------------
  // Engine
  // ---------------------------------------------------------------------------
  // `depth` is the search depth in plies; `movetimeMs` is a safety cap per position so a
  // single complicated position can never stall the whole run. The depth actually reached
  // is stored and shown with every result.
  depthPresets: {
    fast: { label: 'Fast', depth: 10, movetimeMs: 1000 },
    normal: { label: 'Normal', depth: 14, movetimeMs: 2500 },
    deep: { label: 'Deep', depth: 18, movetimeMs: 6000 },
  },
  defaultPreset: 'normal',
  engine: {
    workerUrl: 'vendor/stockfish/stockfish-19-lite-single.js',
    hashMb: 32,
    initTimeoutMs: 30000,
  },

  // ---------------------------------------------------------------------------
  // Game phases
  // ---------------------------------------------------------------------------
  // endgame : combined non-pawn, non-king material of both sides <= endgameMaxNonPawnMaterial
  //           (N=B=3, R=5, Q=9). 20 means e.g. "two rooks each", or "queen + rook vs queen + rook"... ish.
  // opening : full move number <= openingMaxFullmove (and not yet an endgame)
  // middlegame: everything else
  phases: {
    openingMaxFullmove: 10,
    endgameMaxNonPawnMaterial: 20,
  },

  // ---------------------------------------------------------------------------
  // Time pressure (needs [%clk] comments in the PGN)
  // ---------------------------------------------------------------------------
  // A move is "low on time" if the mover had at most max(absoluteSeconds, fractionOfBase * base time)
  // left after playing it. Without a TimeControl header only absoluteSeconds is used.
  timePressure: {
    absoluteSeconds: 15,
    fractionOfBase: 0.1,
    minLowTimeMoves: 5, // below this many low-time moves we do not draw conclusions
    ratioToReport: 1.5, // low-time mistake rate must be this many times the normal rate
  },

  // ---------------------------------------------------------------------------
  // Explanation rules
  // ---------------------------------------------------------------------------
  pieceValues: { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 },
  explain: {
    // Only moves at or worse than this category get an explanation.
    minCategory: 'inaccuracy',
    // "Already winning": win chance before the move is at least this (about +3.5 pawns).
    winningBefore: 75,
    // ...and a mistake/blunder dropped it below this.
    winningAfterBelow: 65,
    // Minimum material (pawn units) the engine's main line must win for the "short tactic" rule.
    materialDropMin: 2,
    // How many plies of the engine's reply line are replayed to look for material changes (even number).
    pvPlies: 4,
    // Smallest piece value counted as "hanging" (1 = pawns too).
    hangingMinValue: 1,
  },

  // ---------------------------------------------------------------------------
  // Pattern report
  // ---------------------------------------------------------------------------
  report: {
    minMovesPerPhase: 15,
    colorGapPoints: 5, // accuracy difference between colours worth mentioning
    minMistakesForPatterns: 3,
    smallSampleGames: 3,
  },

  // ---------------------------------------------------------------------------
  // Data / network / cache
  // ---------------------------------------------------------------------------
  api: {
    base: 'https://api.chess.com/pub/player',
    delayMs: 600, // pause between sequential requests
    rateLimitRetries: 2,
    rateLimitWaitMs: 4000,
    maxExtraMonths: 2,
  },
  analysis: {
    maxGamesPerRun: 100,
    maxPlies: 400,
  },
  cache: {
    keyPrefix: 'movecoach:v1:',
    maxEntries: 100,
    // bump when classification/explanation logic changes so stale results are ignored
    logicVersion: 3,
  },
};

// Ordered from best to worst (atLeast() relies on this order).
export const CATEGORIES = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'];

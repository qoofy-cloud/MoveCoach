# MoveCoach

A free, static website that analyzes your chess games with **Stockfish running in your own browser** and explains your mistakes in plain English. No backend, no build step, no account, nothing uploaded.

![Move analysis](docs/02-analyzed-game.png)

## What it does

- **Load games** from a Chess.com username + month (official Published-Data API) or by pasting / opening a **PGN from any site**.
- **Analyze** each move with Stockfish 19 (lite, single-threaded WASM) in a Web Worker. Choose Fast / Normal / Deep, watch the progress bar, cancel at any time.
- **Classify** every move (brilliant / great / best / excellent / good / book / inaccuracy / mistake / miss / blunder), show the counts for each side, and compute an accuracy % and an estimated game rating.
- **Explain** mistakes with rule-based templates (hanging piece, missed capture, missed mate, fork/check, material lost to a short tactic, throwing away a winning position). If no rule matches, it only says what the engine found and does not guess why.
- **Pattern report** over several games: accuracy by phase, mistakes under time pressure (from `[%clk]` data), most common mistake types, White vs Black, and the three most useful things to work on, each with its evidence.
- **Faster analysis**: one engine per spare CPU core (up to 4) searches different positions of a game at the same time. Every search starts from an empty hash, so results do not depend on which engine got which position.
- **Share links**: "Copy link" packs the game and the current move into the part of the address after `#` (compressed, about 500 characters). Browsers never send that part to a server, so nothing is uploaded; whoever opens the link analyzes the game on their own device.- SVG board, evaluation bar, evaluation graph, colored move list, keyboard navigation (← → Home End), light or dark colours to match your device, mobile layout.
- Optional, quiet sound effects (a soft wooden tap for moves, a slightly fuller one for captures, a faint tone for check, a gentle chime when analysis finishes). They are synthesized in the browser, and only play when you step forward one move or an analysis finishes.

| | |
|---|---|
| ![Main page](docs/01-main.png) | ![Pattern report](docs/03-pattern-report.png) |
| ![Mobile](docs/04-mobile.png) | |

## Run locally

You need any static file server (browsers will not load ES modules or WASM from `file://`). No install step.

```powershell
cd movecoach
python -m http.server 8765
```

Then open <http://localhost:8765>. (Any other static server works too: `npx serve`, `php -S localhost:8765`, ...)

The engine needs **no special headers** (no COOP/COEP): the single-threaded build does not use `SharedArrayBuffer`. The server only has to send `.wasm` files as `application/wasm`; every common host does.

### Unit tests

Open <http://localhost:8765/tests/tests.html> (runs in the browser, shows pass/fail). If you have Node 18+ you can also run `node tests/run-node.mjs`.

The tests cover move classification boundaries, the explanation rules (including garbage engine data), PGN parsing (comments, clocks, variations, multiple games, illegal moves, unterminated comments, bad FEN, variants), the Chess.com response parsing and HTTP error handling (404, 410, 429 with retry, 500, invalid JSON, network failure), engine output parsing, the analysis pipeline with a fake engine, the report aggregation, and the cache.

## Deploy for free

The whole `movecoach` folder is the site. There is nothing to build.

**GitHub Pages**
1. Put the contents of `movecoach/` at the root of a repository (or keep the folder and set the Pages source accordingly).
2. Settings → Pages → Deploy from branch → `main` / root.
3. Your site is at `https://<user>.github.io/<repo>/`. All paths in the project are relative, so sub-paths work.

**Cloudflare Pages**
1. Create a project, connect the repository (or use "Direct upload" and drop the folder).
2. Framework preset: *None*. Build command: *(empty)*. Output directory: `movecoach` (or `/` if the folder is the repo root).

Because the license is GPL-3.0, keep `LICENSE` and the footer attributions with the deployed files, and keep the source available (a public repository does this).

## How the analysis works (and its limits)

- Every position of the game is searched once at the chosen depth (each also has a time cap per position, see `js/config.js`). Positions are scored for the side to move and converted to White's point of view.
- A move's **loss** is the drop in the mover's *win chance* (a sigmoid of the evaluation) compared with the engine's best move. Thresholds are in `js/config.js`:

  | Category | Win-chance points lost |
  |---|---|
  | Best | ≤ 0.2 (the engine's first choice) |
  | Excellent | ≤ 2 |
  | Good | ≤ 5 |
  | Inaccuracy | ≤ 10 |
  | Mistake | ≤ 20 |
  | Blunder | > 20 |

- Extra labels (MoveCoach's own approximations; Chess.com's exact method is not public):
  - **Brilliant**: a move losing at most 2 points that newly offers at least 2 pawns' worth of material.
  - **Great**: the engine's best move where the second-best is at least 20 points worse (checked with an extra two-line search).
  - **Book**: the game is still following a small built-in list of main opening lines (`js/book.js`).
  - **Miss**: right after the opponent's mistake or blunder, a 65%+ position was let slip below 65%.
- **Game rating** starts from the player's rating in the PGN and shifts with that game's accuracy; without a rating it uses a rough curve (`CONFIG.rating`). Accuracy blends the plain and harmonic means of per-move accuracy. Neither is Chess.com's formula, which is not published.

- Accuracy per move = `103.1668·exp(−0.04354·loss) − 3.1669` clamped to 0-100; a side's accuracy is the plain average. (Same published fits as Lichess; MoveCoach's numbers are *not* the same as any other site's.)
- Phases: opening = first 10 moves; endgame = ≤ 20 points of non-pawn material left on the board; everything else is middlegame.
- Low on time = ≤ max(15 s, 10 % of the starting time) left after the move. Needs `[%clk]` comments in the PGN (Chess.com PGNs have them). Conclusions need at least 5 low-time moves.
- Explanations only use facts that can be checked (the engine's best move and main line, board attacks, material counts). Pattern-based explanations are worded as hints ("the engine's line suggests…") and labeled; direct engine facts (forced mate, evaluation change) are labeled as such. The lite engine is strong but not perfect and the depth is limited, so treat everything as guidance.
- No opening book: early moves are judged by the engine like any others.
- Standard chess only (variants / Chess960 entries are skipped).

## Data, privacy and API use

- Chess.com data comes only from the documented endpoint `https://api.chess.com/pub/player/{username}/games/{YYYY}/{MM}`, requested sequentially with a short pause, with a retry on rate limiting (HTTP 429). Unknown users, months without games, rate limits and network problems each show a clear message.
- Your browser's localStorage holds **your own analysis results** (so re-opening the same games is instant; "Clear saved results" deletes them). Nothing is sent anywhere except the Chess.com API request.

## Project layout

```
index.html, css/style.css
js/config.js     all thresholds and presets
js/classify.js   win chance, loss → category, accuracy
js/explain.js    rule-based explanations, phase detection
js/pgn.js        PGN tokenizer + validation with chess.js
js/chesscom.js   Published-Data API client
js/engine.js     UCI wrapper around the Stockfish worker
js/analyzer.js   runs the engine over a game, builds results
js/report.js     multi-game pattern report
js/board.js      SVG board;  js/pieces.js piece artwork
js/sound.js      quiet synthesized sound effects (Web Audio, no audio files)
js/share.js      share-link encoding / decoding
js/cache.js      localStorage cache;  js/app.js UI
vendor/          Stockfish.js (lite, single) + chess.js
tests/           unit tests;  docs/ screenshots (+ capture.ps1 helper)
```

## License and attribution

MoveCoach is licensed under the **GNU General Public License v3.0** (see [`LICENSE`](LICENSE)), because it distributes Stockfish, which is GPL-3.0.

- **Stockfish** © the Stockfish developers (see its [AUTHORS](https://github.com/official-stockfish/Stockfish/blob/master/AUTHORS) file), GPL-3.0. Source: <https://github.com/official-stockfish/Stockfish>
- **Stockfish.js** (WebAssembly build, lite single-threaded, v19.0.2) by Nathan Rugg and contributors, GPL-3.0. Source and releases: <https://github.com/nmrugg/stockfish.js>. Obtained from the [`stockfish` npm package](https://www.npmjs.com/package/stockfish) unmodified.
- **chess.js** © Jeff Hlywa, BSD-2-Clause (`vendor/chess.js/LICENSE`). <https://github.com/jhlywa/chess.js>
- **Piece artwork**: "Cburnett" set by Colin M.L. Burnett, CC BY-SA 3.0 / GPL (also BSD), via Wikimedia Commons and the Lichess project; see `assets/pieces/LICENSE.txt`.
- Sample games are public-domain classics (Morphy 1858, Anderssen 1851 and 1852).

**Not affiliated with or endorsed by Chess.com. Uses Chess.com's public API and Stockfish.** "Chess.com" is a trademark of its owner and is used here only to say which data source the tool reads.

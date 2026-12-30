# MoveCoach

A free, static website that analyzes your chess games with **Stockfish running in your own browser** and explains your mistakes in plain English. No backend, no build step, no account, nothing uploaded.

![Move analysis](docs/02-analyzed-game.png)

## Keeping your progress

Training progress lives in the browser only, so clearing site data deletes it. **Back up my progress** on the
My Mistakes page saves it to a file; **Restore a backup** loads it again, also on another device.

## Loading games

Type a username and press **Get my games** for the newest 50 (or pick a month). The name is remembered in the
browser, so the latest games load by themselves next time. Click any game to analyze and open it.

The newest 5 games are then analyzed without pressing anything (untick **Analyze my newest games automatically**
under More options to stop that). The newest one opens after a quick, shallow look at every move, marked "Quick
look"; the full analysis replaces it as soon as it is ready. This work pauses when you open another page and steps
aside when you start something yourself. Games that end while the page is open in the background are added when you
come back to it.

Opening **My Mistakes** or **Coach** scans your newest 50 games the same way, skipping those already scanned.

## Installing and offline use

The live site can be installed as an app (the install button in the address bar of Chrome or Edge, "Add to Home
Screen" on a phone). `sw.js` keeps a copy of the site's files, so it also opens without internet; pasted games and
training then still work, loading games from Chess.com does not. Online, the newest version is always used. On
`localhost` this is off unless the address contains `?offline`.

## One click from Chess.com

Open **Analyze with one click from Chess.com** and drag the button to your bookmarks bar. Clicked on the page of one
of your games, it opens MoveCoach with that game. The bookmark only passes on the address of the page (after `#`, so
it is not sent to the web host); the game itself comes from the official API under your saved username. A game that
just ended can take a little while to be published, so the site keeps looking for 3 minutes. Drag the button from the
live site, not from `localhost`. Games against bots are not published by Chess.com; paste their PGN instead.

## Leaving out game types

Untick **Bullet**, **Blitz**, **Rapid** or **Daily** to leave those games out of the game list, the scan, your
mistakes, training and the coach. Nothing is deleted; tick the box to bring them back.

## Accuracy calibration

Chess.com does not publish how it computes accuracy. MoveCoach fits its game accuracy to the scores Chess.com
publishes for 46 public games (92 player scores): the typical difference is about 2.5 points at Normal depth and
3.7 at Fast, and 9 in 10 scores are within 5 points. Individual games can differ more, and move labels and the
game rating are not calibrated this way. The numbers are in `sideAccuracy` in `js/config.js`.

## What it does

- **Load games** from a Chess.com username + month (official Published-Data API) or by pasting / opening a **PGN from any site**.
- **Analyze** each move with Stockfish 19 (lite, single-threaded WASM) in a Web Worker. Choose Fast / Normal / Deep, watch the progress bar, cancel at any time.
- **Classify** every move (brilliant / great / best / excellent / good / book / inaccuracy / mistake / miss / blunder), show the counts for each side, and compute an accuracy % and an estimated game rating.
- **Explain** mistakes with rule-based templates (hanging piece, fork, material lost, missed capture or tactic, missed or allowed mate, king under attack, promotion, throwing away a winning position, and simple positional facts such as castling, development and passed pawns). If no rule matches, it only says what the engine found and does not guess why.
- **Pattern report** over several games: accuracy by phase, mistakes under time pressure (from `[%clk]` data), most common mistake types, White vs Black, your accuracy game by game, results per opening, and the three most useful things to work on, each with its evidence.
- **Faster analysis**: one engine per real CPU core (up to 8, or 4 on devices with little memory). All of them work on the first game, then three games are analyzed at the same time. Every search starts from an empty hash, so results do not depend on which engine got which position.
- **See what happens** plays the engine's answer to your mistake on the board. **Read aloud** lets the coach's voice explain each mistake (off until you turn it on).
- **Share links**: "Share" packs the game and the current move into the part of the address after `#` (compressed, about 500 characters). Browsers never send that part to a server, so nothing is uploaded; whoever opens the link analyzes the game on their own device.
- **My Mistakes**: scans your newest 50 to all games (quick shallow pass, deeper check of suspected mistakes only), groups your errors by type, and lets you replay each position. A move within 5 win-chance points of the best also counts as correct.
- **Play your coach**: a full game against Stockfish at 8 levels, with a coach that stops you at serious mistakes, answers questions in chat (hint, threats, why, best move), judges moves you ask about ("what if I play Nf3?"), speaks with a natural voice that runs on the device (six Kokoro voices on computers, simpler Piper voices elsewhere), and reviews the game at the end. The level adapts to your results. It is rule-based (engine numbers plus board facts), not an AI chat service, and nothing leaves the device.
- **Play out your mistakes**: play your mistake positions out against Stockfish (Easy, Medium or Strong). A second, full-strength search rates each of your moves; one that gives away more than 10 win-chance points is stopped so you can take it back. After 8 moves you pass if you kept your winning chances. Rules in `js/spar.js`.
- **Coach**: a chatbot you can type to (keyword-based, runs in the browser, no AI service) with daily 10-position sessions, spaced repetition (positions return after 1, 3, 7 and 21 days), a streak, and answers computed from your own games. Progress is saved in your browser only.
- SVG board, evaluation bar, evaluation graph, colored move list, keyboard navigation (← → Home End), mobile layout.
- Sound effects for moves, captures, checks and the end of a game (soft wooden sounds made for this site), and pieces that slide to their squares (off when the system asks for reduced motion).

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

- Accuracy per move = `103.1668·exp(−0.04354·loss) − 3.1669` clamped to 0-100; a side's accuracy is that average put on a calibrated scale (`sideAccuracy` in `js/config.js`), and the pattern report uses the same scale. The per-move formula is the fit published by Lichess; MoveCoach's numbers are *not* the same as any other site's.
- The arrow on the board is the best move in the position being shown. "Show the better move" steps back to the position before the played move and shows what was better there.
- **Second look:** moves that seem to be errors (4 to 40 points) or Brilliant are searched again at a deeper level (`verify` in `CONFIG.depthPresets`) before they are judged.
- Material claims are counted by replaying both engine lines until the captures settle, so an even trade is never called a loss.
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
js/board-input.js clicking and dragging pieces, castling
js/sound.js      sound effects (files in assets/sound)
js/share.js      share-link encoding / decoding
js/gameinfo.js   dates, results and opening names for the game list
js/quick.js      the one-click bookmark and the #game= address
js/scan.js       fast mistake scan over many games
js/types.js      bullet / blitz / rapid / daily filter
js/chat.js       coach chatbot (intent matching and replies)
js/training.js   training profile, spaced repetition and coach logic
js/train-ui.js   My Mistakes and Coach pages
js/coach-game.js what the coach says, levels, game review
js/coach-ui.js   the "Play your coach" screen
js/coach-talk.js questions about a particular move, plans
js/voice.js      the coach's voice: playback, choice of voice
js/voices.js     the list of voices and what each needs
js/voice-worker.js text to speech (Kokoro or Piper, ONNX Runtime, eSpeak NG)
js/kokoro-model.js makes the small Kokoro model fast in browsers
js/voice-text.js notation to words, short forms, input for the voice model
js/judge.js      full-strength ratings of single positions
js/spar.js       rules for playing mistakes out against the engine
js/spar-ui.js    the "Play the engine" screen
js/cache.js      localStorage cache;  js/app.js UI
sw.js            offline copy;  manifest.webmanifest + assets/icons: installing as an app
vendor/          Stockfish.js (lite, single) + chess.js
tests/           unit tests;  docs/ screenshots (+ capture.ps1 helper)
```

## License and attribution

MoveCoach is licensed under the **GNU General Public License v3.0** (see [`LICENSE`](LICENSE)), because it distributes Stockfish, which is GPL-3.0.

- **Stockfish** © the Stockfish developers (see its [AUTHORS](https://github.com/official-stockfish/Stockfish/blob/master/AUTHORS) file), GPL-3.0. Source: <https://github.com/official-stockfish/Stockfish>
- **Stockfish.js** (WebAssembly build, lite single-threaded, v19.0.2) by Nathan Rugg and contributors, GPL-3.0. Source and releases: <https://github.com/nmrugg/stockfish.js>. Obtained from the [`stockfish` npm package](https://www.npmjs.com/package/stockfish) unmodified.
- **chess.js** © Jeff Hlywa, BSD-2-Clause (`vendor/chess.js/LICENSE`). <https://github.com/jhlywa/chess.js>
- **Natural voices**: [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) by hexgrad, Apache-2.0, in the 8-bit [ONNX version](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX), downloaded from Hugging Face at a fixed version (92 MB, once). It runs through WebGPU with ONNX Runtime Web 1.22.0 (MIT, `vendor/onnxruntime-webgpu`). Browsers are slow at the model's 8-bit convolutions, so `js/kokoro-model.js` rewrites them as normal ones after the download and cuts the model in two: planning on the processor, audio on the graphics chip. Phones, tablets and devices without WebGPU, or where it is too slow, use a simple voice instead.
- **Simple voices**: [Piper voices](https://huggingface.co/rhasspy/piper-voices) Kristin and John (public domain, LibriVox) and Cori (Hi-Fi TTS dataset, NVIDIA, CC BY 4.0), downloaded by the visitor's browser from Hugging Face at a fixed version (63 MB, once) and not stored in this repository. Run with ONNX Runtime Web 1.22.0 (MIT) and phonemizer.js 1.2.1 (Apache-2.0, contains eSpeak NG, GPL-3.0-or-later), both in `vendor/`.
- **Sound effects**: made for MoveCoach (GPL-3.0) by `assets/sound/make-sounds.py`, which computes wooden tones; no recordings are used. Chess.com's own sound files are copyrighted and not included.
- **Piece artwork**: "Cburnett" set by Colin M.L. Burnett, CC BY-SA 3.0 / GPL (also BSD), via Wikimedia Commons and the Lichess project; see `assets/pieces/LICENSE.txt`.
- Sample games are public-domain classics (Morphy 1858, Anderssen 1851 and 1852).

**Not affiliated with or endorsed by Chess.com. Uses Chess.com's public API and Stockfish.** "Chess.com" is a trademark of its owner and is used here only to say which data source the tool reads.

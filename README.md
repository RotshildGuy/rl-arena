# RL Arena

[![CI](https://github.com/RotshildGuy/rl-arena/actions/workflows/ci.yml/badge.svg)](https://github.com/RotshildGuy/rl-arena/actions/workflows/ci.yml)
[![Deploy](https://github.com/RotshildGuy/rl-arena/actions/workflows/deploy.yml/badge.svg)](https://github.com/RotshildGuy/rl-arena/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A daily motorsport championship where the drivers are reinforcement-learning models trained in the browser.**

Players shape a reward function with ten sliders, train a driver (DQN or a genetic algorithm) in a Web Worker, and enter it into the championship. Every evening at 20:00 Israel time a server-side Grand Prix runs qualifying, heats and a final, and the race is broadcast live to every client in sync.

**Live:** <https://rl-arena.web.app> (Hebrew and English, works on mobile)

## Highlights

- **Neural networks and RL from scratch.** A hand-written MLP in TypeScript (forward/backward pass, Adam, gradient clipping) with no ML library and no GPU. Double DQN with a replay buffer, a target network and Huber loss, plus a neuroevolution trainer.
- **Multi-agent training.** Up to four models learn in one shared environment, each with its own network and reward table, so they learn to race in traffic.
- **Deterministic simulation.** A seeded 2D car-physics engine with tyre grip limits, drifting and wall impacts. Replays store only the actions each car took, run-length encoded (about 8 KB per car per session), and re-simulate the race exactly.
- **Server-authoritative race day.** A scheduled Cloud Function freezes every entered car's weights at the entry deadline, builds the grid, runs the whole day and writes the results and replays. Clients cannot write results or read other players' weights.
- **Synced live broadcast.** The simulation step comes from wall-clock time, not a frame counter, so every viewer sees the same corner at the same second. Late joiners and background tabs catch up silently.
- **Offline-first.** Without Firebase the whole app, the championship included, runs locally on IndexedDB.

## Tech stack

| Area | Tools |
|---|---|
| Frontend | React 19, TypeScript (strict), Vite, Zustand, Canvas 2D |
| ML / simulation | Custom MLP, Double DQN, genetic algorithm, Web Workers |
| Backend | Firebase Auth (Google, email, anonymous), Firestore, Cloud Functions v2 (scheduled) |
| Hosting / CI | Firebase Hosting, GitHub Actions (CI, per-branch preview channels, deploy on `main`) |
| Testing | Vitest unit tests, plus a sanity suite for the learning core and championship rules |

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[React UI] <--> TW[Trainer worker<br/>DQN / GA]
    UI --> IDB[(IndexedDB)]
    UI --> RP[Replay player<br/>deterministic sim]
  end
  UI -- "own models and entry" --> FS[(Firestore)]
  CF[Cloud Function<br/>scheduled race day] -- "freeze weights, race,<br/>write result + replay" --> FS
  FS -- "card, result, replay" --> RP
```

```
src/
  core/
    nn/        MLP (forward, backward, Adam) and weight serialisation
    rl/        DQN, genetic algorithm, replay buffer, multi-learner training session
    games/     game contract and the racing env: physics, sensors, rewards, rendering
    champ/     schedule, grid and heats, scoring, standings, replays, records
  server/      the race day the Cloud Function runs (same code as the client)
  workers/     training and local race-day workers
  storage/     IndexedDB and Firestore adapters
  ui/          screens, components, state
  i18n/        Hebrew and English dictionaries, typed against each other
functions/     Cloud Functions entry point (bundles src/server at deploy time)
scripts/       sanity suite, benchmarks, house-driver training, tooling
```

## How the learning works

**Observation (24 values):** nine ray-cast wall distances, velocity in the car's frame, the direction and distance to the next two checkpoints, and the relative position and velocity of the two nearest opponents (zero-padded when alone, so the input size never changes).

**Actions (9):** gas / coast / brake times left / straight / right.

**Reward:** ten channels (checkpoints, laps, finishing, speed, wall hits, car contact, reversing, idling, time pressure, overtakes), each set by a 1-10 slider and mapped to hidden weights. Wall penalties apply on impact rather than per step, because a continuous penalty teaches the agent that parking is cheaper than driving.

| | DQN | Genetic algorithm |
|---|---|---|
| Per step | one gradient update | simulation only |
| Throughput (4 cars) | ~1,800 env steps/s | ~45,000 env steps/s |
| Sample efficiency | high, converges in ~90 episodes | low |
| Default on | every device (since season 3) | opt-in |

Since season 3 the genetic algorithm races every genome twice per generation and ranks it on the mean, carries the elites over with their race history, mutates in proportion to each layer's natural spread, saves the leader on the mean rather than the single best race ever seen, and judges each heat on its first 2,400 steps (about five laps) instead of the full ten, for about twice the generations in the same time. Over four minutes of training on one circuit it now lands within about 5% of DQN's lap times; before, its models were 40% slower or did not finish. A saved GA model keeps only its network shape when it continues training; everything else comes from the current defaults.

DQN does not improve steadily: a driver that finishes every race can forget a corner a few thousand updates later. So while a DQN model trains, copies of it sit an exam in the background (`src/core/rl/exam.ts`): four short qualifying runs from different starts, the full distance alone and three races in traffic, greedy, on the same track, distance and car setup. Finishing counts first and pace second, and the weights saved are the best ones so far, checked against the current ones at the moment of saving. A continued model is examined as it arrived, so more training on the same track never replaces it with one that did worse in the exam. A driver that fails three exams in a row, when its best version finished every heat, goes back to that version and trains on from there. The learning rate falls from 5e-4 to 1e-4 between updates 100,000 and 200,000. It learns from ten steps of real rewards at a time rather than one, and every 5,000 updates hidden units that have gone silent get fresh weights. Without those two a driver with millions of updates behind it could end up believing its own inflated estimates (a real one valued every position at 200 to 600, where about 35 was true) with most of a layer dead, and no further training brought it back. Together these are for drivers continued over many sessions, circuits and slider changes: at the full rate they could unlearn even pulling away from the grid.

Default network: `24 -> 64 -> 64 -> 9`, about 34 KB as base64. The gradient step dominates training time (`scripts/bench.ts`), which is why the defaults stay small.

## Championship rules in brief

- One round a day, eight rounds a season, four circuits per season drawn from a pool with a seeded shuffle, so every client agrees without a server call. A circuit added to the pool can be guaranteed a place in its first season (`debut`); season 3 introduces "Harbor", a narrow street circuit with a hairpin.
- The broadcast is drawn in 3D with three.js (loaded on that screen only, with the 2D view as a fallback), and a director camera picks the car and the angle from what is happening in the race.
- Solo qualifying sets the grid. Fields above ten cars race serpentine-seeded heats into a final.
- Standard 25-18-15-12-10-8-6-4-2-1 scoring, +1 for the fastest lap. A car that covers less than half the winner's distance is not classified.
- Two cars per team. Team names are unique per account, and the server enforces both when it builds the grid.
- Results and race cards are write-once. Exact weight copies of another team's car are fingerprinted and flagged.
- Since season 5 (round 33) each car races on its own setup, chosen before training and saved with the model: balanced, high wing (more grip and braking, lower top speed) or low wing (higher top speed, less grip). It is free and a trade-off - a reference driver finds each setup fastest on some circuits and slowest on others (`scripts/setupCheck.ts`). The balanced car drives exactly as cars did before setups, so older replays are unchanged.
- Coins can also be bet on the winner of the next race or of the season, a driver or a team. The odds come from hidden ratings of every driver and team, kept across seasons and never shown, and fitted to who actually won (`scripts/oddsCheck.ts`); season odds simulate the rounds still to run, so they shorten as the season goes. A bet can be anything from 5 coins to everything the team has. Bets are private, paid at the odds of the field that actually lined up, and settled on the server.
- Coins earned from results buy paint only: colours, patterns, body shapes, wings, rims, helmets, drift smoke, a number for each car and a team emblem built from a fixed set of shapes, symbols and colours. A team's cars share one colour and are told apart by their numbers. Nothing bought changes how a car drives, and every browser re-derives each team's earnings before it paints a car.

## Security model

- The Firebase web config is a public identifier, served to every browser. Access is enforced by Firestore security rules, which are kept outside the repository and deployed manually, so no automated workflow can overwrite them.
- `users/{uid}/...` is private to its owner. `arena/{id}` is readable by signed-in users, writable only by the car's owner, with every field typed and size-capped. Weights under `arena/{id}/data` are owner-only.
- Race cards, frozen weights, results and replays are written only by the server (Admin SDK). Results and replays become readable at lights-out.
- User-chosen names are checked for links, email addresses and invisible bidi characters on the client and length-capped again in the rules.
- `shop/{uid}` (purchases and what the car wears) is public to read and writable only by its owner. Since season 2 its `equipped` map may hold up to 16 fields (it was 10), to fit the body shape, wings, rims, per-car numbers and the emblem. Season 4 adds `equipped.celebration` (the podium celebration), still within the 16; no rule change is needed.
- Season 6 (packs) changes the `shop/{uid}` rule, in `firestore.rules.example`: the document may also hold `prizes` (read only for the dev server's sample teams) and `gifts`, and `equipped` may hold up to 24 fields (23 with every prize on). `gifts` is the daily gift packs: it can only grow, one claim at a time, and a new claim must be for today's UTC day by the server's clock, later than the last one, name a round from 41 on whose race card does not exist yet, and be stamped now. The rule also refuses any write that drops a purchase, so a browser that failed to read the document cannot empty it. Packs are never bought and their prizes are never sold. A prize the team already has pays coins instead (common 10, rare 25, epic 60, legendary 150), counted like race income from published data once the pack opens (`earnedCoins` with the team's `gifts`); the bets settlement in the functions counts them too, so the functions need a redeploy (`npm run build:functions`, then deploy). What a pack gave is not stored: every browser works it out from the claim, the team id and that round's card (the seed the server draws at the lock and every car's weights fingerprint), counts the streak from the claimed days (every third day in a row is a premium pack), and checks a car's prizes against it (`src/core/champ/packs.ts`).
- Season 5 needs three rule changes, all in `firestore.rules.example`: `arena/{id}` may carry a `setup` field (one of the three setup ids); `users/{uid}/bets/{betId}` is readable and creatable by its owner only, never updated or deleted, and only while the race it names has not started; `wallets/{uid}` is public to read and written only by the server, which publishes each team's net from finished bets there so other browsers can count it when they check that team's purchases. `settlements/{raceId}` is the server's own bookkeeping, closed to every browser.
- Purchases are dated, which changes two rules in `firestore.rules.example`. `shop/{uid}` may hold `orders`, a list of `{at, items}` that only grows, one order per write, stamped now and naming only what that write buys. A bet may hold `orders`, how many orders its team had made when it was placed, and the rule checks the count against the shop document. A bet's stake is then checked only against purchases made before it, so spending its winnings does not void it, and coins already spent cannot be staked. Both fields may be left out (a page opened before the update): then every purchase counts against the bet. Publish the rules before the site, and redeploy the functions, which settle the bets.
- `firestore.rules.example` is the rules file the site runs, with the moderator's uid replaced by a placeholder.
- Season 4 removed the friends' leagues; the app no longer reads or writes `leagues/{id}`, and the collection was never created. The owner can delete the `leagues` rule from `firestore.rules`.
- Fonts are self-hosted, and the hosting config sets `nosniff`, a strict referrer policy and a restrictive permissions policy.

## Running locally

```bash
npm ci
npm run dev          # http://localhost:5173, fully local without Firebase
```

To connect a Firebase project, copy `.env.example` to `.env.local` and fill in the web app config.

| Command | What it does |
|---|---|
| `npm test` | Vitest unit tests |
| `npm run sanity` | gradient check, XOR, DQN and GA learning, physics, schedule, scoring, replay determinism |
| `npm run typecheck` | strict TypeScript over app and scripts |
| `npm run build` | production build into `dist/` |
| `npm run champ` | run a full championship day from the command line |

## Deployment

- Every push and pull request runs CI: typecheck, unit tests and the sanity suite.
- Every branch other than `main` is built and published to its own Firebase Hosting preview channel.
- A push to `main` runs the same checks and deploys to production. The deploy refuses to publish a build that is missing the Firebase config.
- Cloud Functions are deployed manually (`firebase deploy --only functions`), which bundles `src/server` into the function first.

## License

[MIT](LICENSE). Bundled fonts (Heebo, JetBrains Mono) are under the SIL Open Font License, included in `public/fonts`.

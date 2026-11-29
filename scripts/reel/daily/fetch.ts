/**
 * Everything the daily race reel needs about one round, pulled from Firestore.
 *
 *   npx tsx scripts/reel/daily/fetch.ts [round]
 *
 * Without a round it takes the last round whose result is in (the race that ran
 * the evening before the reel goes out). Writes into reel-out/daily/<raceId>/:
 *
 * - base.json     the final (or the single race) ready for race.cjs: card, the one
 *                 session, its replay and the team shops. The day's script adds
 *                 cards, awards and the timeline to a copy of it.
 * - context.json  the facts the narration is written from: the day, the table
 *                 before and after, and the season storylines worked out below.
 *
 * Reads with firebase-admin from functions/node_modules and the machine's
 * Application Default Credentials (gcloud auth application-default login).
 * Writes nothing to Firestore.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildStandings, type DriverStanding, type TeamStanding } from '../../../src/core/champ/points';
import { trackRecords } from '../../../src/core/champ/records';
import { planSessions, lapsFor } from '../../../src/core/champ/format';
import {
  SEASON_ROUNDS,
  seasonNumber,
  seasonId,
  roundInSeason,
  raceIdForRound,
  trackForRound,
  startsAtForRound,
} from '../../../src/core/champ/schedule';
import { TRACK_DEFS } from '../../../src/core/games/racing/tracks';
import { POINTS, FASTEST_LAP_BONUS } from '../../../src/core/champ/points';
import type { RaceCard, RaceResult } from '../../../src/core/champ/types';

const root = path.resolve(import.meta.dirname, '../../..');
const req = createRequire(path.join(root, 'functions/package.json'));
const { initializeApp } = req('firebase-admin/app');
const { getFirestore } = req('firebase-admin/firestore');
initializeApp({ projectId: 'reinforcement-learning-ed0ed' });
const db = getFirestore();

/** The site operator's own team. The reel talks about it like any other, just not too often - see DAILY.md. */
const OPERATOR_UID = 'p9ugErVvkrSRYmXf7F4r25BZfze2';

const trackName = (id: string) => TRACK_DEFS.find((t) => t.id === id)?.name ?? id;
const israelDate = (ms: number) =>
  new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'numeric' }).format(ms);

async function loadSeason(n: number): Promise<{ cards: RaceCard[]; results: Map<string, RaceResult> }> {
  const snap = await db.collection('seasons').doc(seasonId(n)).collection('races').get();
  const cards: RaceCard[] = [];
  const results = new Map<string, RaceResult>();
  for (const d of snap.docs) {
    const card = d.data() as RaceCard;
    const res = await d.ref.collection('result').doc('final').get();
    if (!res.exists) continue;
    cards.push(card);
    results.set(card.id, res.data() as RaceResult);
  }
  cards.sort((a, b) => a.round - b.round);
  return { cards, results };
}

function upTo(season: { cards: RaceCard[]; results: Map<string, RaceResult> }, round: number) {
  const cards = season.cards.filter((c) => c.round <= round);
  return { cards, results: new Map([...season.results].filter(([id]) => cards.some((c) => c.id === id))) };
}

/** The canonical driver key an entry id belongs to, in a standings table. */
function driverOf(table: DriverStanding[], entryId: string) {
  return table.find((d) => d.entryIds.includes(entryId));
}

async function main() {
  const asked = process.argv[2] ? Number(process.argv[2]) : null;
  // Latest settled round: walk back from the round that should have raced last.
  let round = asked ?? 0;
  if (!round) {
    const now = Date.now();
    let r = 1;
    while (startsAtForRound(r + 1) < now) r++;
    round = r;
  }
  const n = seasonNumber(round);
  const season = await loadSeason(n);
  let card = season.cards.find((c) => c.round === round);
  if (!card && !asked) {
    card = season.cards.at(-1);
    if (card) round = card.round;
  }
  if (!card) throw new Error(`no result for round ${round} (${raceIdForRound(round)}) yet`);
  const raceId = card.id;
  const result = season.results.get(raceId)!;
  const ref = db.collection('seasons').doc(seasonId(n)).collection('races').doc(raceId);

  // --- the video's base: the deciding session only, with its own seed and laps
  const plan = planSessions(card.qualifying.map((q) => q.entryId), card.round);
  const last = plan[plan.length - 1];
  // Reels run on origin/main's game code, which may predate `seedMs` (round 36
  // parallel stages); there the seed offset is still `offsetMs`.
  const seedMs = (last as { seedMs?: number }).seedMs ?? last.offsetMs;
  if (!Number.isFinite(card.seed + seedMs)) throw new Error(`no seed for ${card.id}`);
  const session = result.sessions.find((s) => s.sessionId === last.id)!;
  const replay = (await ref.collection('replay').doc(last.id).get()).data();
  const shops: Record<string, unknown> = {};
  for (const uid of new Set(card.entries.map((e) => e.uid))) {
    const s = await db.collection('shop').doc(uid).get();
    if (s.exists) shops[uid] = s.data();
  }
  const base = {
    card: { ...card, seed: card.seed + seedMs, laps: lapsFor(last) },
    result: { pole: null, sessions: [session], places: result.places },
    replay: { race: { cars: replay!.cars } },
    shops,
  };

  // --- tables before and after the round
  const after = buildStandings(upTo(season, round));
  const before = buildStandings(upTo(season, round - 1));
  const entries = new Map(card.entries.map((e) => [e.id, e]));
  const operator = (uid: string) => uid === OPERATOR_UID;

  const driverRows = after.drivers.map((d) => {
    const b = before.drivers.find((x) => x.entryIds.some((id) => d.entryIds.includes(id)));
    return {
      pos: d.position,
      prevPos: b?.position ?? null,
      driver: d.driver,
      team: d.team,
      operator: operator(d.uid),
      points: d.points,
      gained: d.points - (b?.points ?? 0),
      wins: d.wins,
      podiums: d.podiums,
      poles: d.poles,
      starts: d.starts,
    };
  });
  const teamRows = (t: TeamStanding[], prev: TeamStanding[]) =>
    t.map((x) => {
      const b = prev.find((p) => p.uid === x.uid);
      return { pos: x.position, prevPos: b?.position ?? null, team: x.team, operator: operator(x.uid), points: x.points, gained: x.points - (b?.points ?? 0), wins: x.wins };
    });

  // --- the day
  const name = (id: string | null) => (id ? entries.get(id)?.driver ?? id : null);
  const team = (id: string) => entries.get(id)?.team ?? '-';
  const heats = result.sessions
    .filter((s) => s.sessionId !== last.id)
    .map((s) => {
      const p = plan.find((x) => x.id === s.sessionId);
      const w = s.classification[0];
      return { name: p?.name ?? s.sessionId, field: s.classification.length, winner: name(w.entryId), team: team(w.entryId), operator: operator(entries.get(w.entryId)?.uid ?? '') };
    });
  const finalists = new Set(session.classification.map((f) => f.entryId));
  const leaders = session.classification.length
    ? Array.from({ length: Math.max(...session.classification.map((f) => f.lapPositions.length)) }, (_, lap) =>
        session.classification.find((f) => f.lapPositions[lap] === 1)?.entryId ?? null,
      )
    : [];
  const leadChanges = leaders.filter((id, i) => i > 0 && id && leaders[i - 1] && id !== leaders[i - 1]).length;
  const finalRows = session.classification.map((f) => {
    const place = result.places.find((p) => p.entryId === f.entryId);
    return {
      pos: f.position,
      driver: name(f.entryId),
      team: team(f.entryId),
      operator: operator(entries.get(f.entryId)?.uid ?? ''),
      grid: f.gridPos,
      gained: f.gridPos - f.position,
      lapsLed: f.lapsLed,
      overtakes: f.overtakes,
      wallHits: f.wallHits,
      carHits: f.carHits,
      bestLapMs: f.bestLapMs,
      gapMs: f.gapMs,
      status: f.status,
      points: place?.points ?? 0,
    };
  });

  // --- storylines
  const { index, of } = roundInSeason(round);
  const roundsLeft = of - index;
  const maxPerRound = POINTS[0] + FASTEST_LAP_BONUS;
  const leader = driverRows[0];
  const stillInIt = driverRows.filter((d) => d.points + roundsLeft * maxPerRound >= (leader?.points ?? 0)).map((d) => d.driver);
  const seasonWinners = new Map<string, number>();
  for (const c of season.cards.filter((c) => c.round <= round)) {
    const w = season.results.get(c.id)!.places.find((p) => p.position === 1);
    const d = w && driverOf(after.drivers, w.entryId);
    if (d) seasonWinners.set(d.driver, (seasonWinners.get(d.driver) ?? 0) + 1);
  }
  // Consecutive wins by today's winner, counting back from today.
  const winnerId = result.places.find((p) => p.position === 1)?.entryId ?? null;
  const winner = winnerId ? driverOf(after.drivers, winnerId) : undefined;
  let streak = 0;
  for (const c of [...season.cards].filter((c) => c.round <= round).reverse()) {
    const w = season.results.get(c.id)!.places.find((p) => p.position === 1);
    if (w && winner?.entryIds.includes(w.entryId)) streak++;
    else break;
  }
  const firstTimers = (field: 'wins' | 'podiums') =>
    driverRows.filter((d) => d[field] === 1 && (field === 'wins' ? d.gained >= POINTS[0] : true)).map((d) => d.driver);
  const newcomers = card.entries
    .filter((e) => !season.cards.some((c) => c.round < round && c.entries.some((x) => x.id === e.id || (x.uid === e.uid && x.driver === e.driver))))
    .map((e) => ({ driver: e.driver, team: e.team, operator: operator(e.uid) }));

  // Earlier visits to this circuit, this season and the one before.
  const prevSeason = n > 1 ? await loadSeason(n - 1) : null;
  const visits = [...(prevSeason?.cards ?? []), ...season.cards]
    .filter((c) => c.trackId === card!.trackId && c.round < round)
    .map((c) => {
      const res = (c.seasonId === seasonId(n) ? season.results : prevSeason!.results).get(c.id)!;
      const w = res.places.find((p) => p.position === 1)!;
      const e = c.entries.find((x) => x.id === w.entryId);
      return { round: c.round, season: seasonNumber(c.round), winner: e?.driver ?? '-', team: e?.team ?? '-' };
    });
  const recNow = trackRecords([...(prevSeason?.cards ?? []), ...season.cards].filter((c) => c.round <= round), new Map([...(prevSeason?.results ?? []), ...season.results]));
  const rec = recNow.find((r) => r.trackId === card!.trackId);
  const recordsToday = rec
    ? (['lap', 'quali', 'distance'] as const).filter((k) => rec[k]?.raceId === raceId).map((k) => ({ kind: k, driver: rec[k]!.driver, team: rec[k]!.team, ms: rec[k]!.ms }))
    : [];
  const prevChampions = prevSeason
    ? (() => {
        const t = buildStandings(prevSeason);
        return { driver: t.drivers[0]?.driver, driverTeam: t.drivers[0]?.team, team: t.teams[0]?.team };
      })()
    : null;

  const nextR = round + 1;
  const context = {
    raceId,
    round,
    season: n,
    roundInSeason: index,
    roundsInSeason: of,
    roundsLeft,
    isOpener: index === 1,
    isFinale: index === of,
    raceDay: israelDate(card.startsAt),
    track: { id: card.trackId, name: trackName(card.trackId) },
    format: { entrants: card.entries.length, heats: heats.length, finalists: finalists.size, laps: lapsFor(last) },
    next: {
      round: nextR,
      season: seasonNumber(nextR),
      roundInSeason: roundInSeason(nextR).index,
      isOpener: roundInSeason(nextR).index === 1,
      isFinale: roundInSeason(nextR).index === SEASON_ROUNDS,
      track: trackName(trackForRound(nextR)),
    },
    pole: name(result.pole),
    fastestLap: result.fastestLap ? { driver: name(result.fastestLap.entryId), ms: result.fastestLap.ms } : null,
    heats,
    final: finalRows,
    eliminated: card.entries.filter((e) => !finalists.has(e.id)).map((e) => ({ driver: e.driver, team: e.team, operator: operator(e.uid) })),
    leadChanges,
    newcomers,
    standings: { drivers: driverRows, teams: teamRows(after.teams, before.teams) },
    story: {
      leader: leader ? { driver: leader.driver, team: leader.team, operator: leader.operator, points: leader.points, changed: leader.prevPos !== 1 } : null,
      gapToSecond: driverRows[1] ? leader.points - driverRows[1].points : null,
      maxPointsLeft: roundsLeft * maxPerRound,
      stillInIt,
      clinched: roundsLeft > 0 && stillInIt.length === 1 ? leader.driver : null,
      winnerStreak: streak,
      winnersThisSeason: Object.fromEntries(seasonWinners),
      firstWinThisSeason: firstTimers('wins'),
      firstPodiumThisSeason: driverRows.filter((d) => d.podiums === 1 && finalRows.some((f) => f.driver === d.driver && f.pos <= 3)).map((d) => d.driver),
      biggestClimber: [...finalRows].sort((a, b) => b.gained - a.gained)[0] ?? null,
      trackHistory: visits,
      recordsToday,
      previousSeasonChampions: prevChampions,
      // The table without the operator's team, each with the gap to the one ahead of it:
      // the battles the reel can talk about (see DAILY.md, "the operator's team").
      restDrivers: driverRows
        .filter((d) => !d.operator)
        .slice(0, 8)
        .map((d, i, a) => ({ driver: d.driver, team: d.team, points: d.points, gained: d.gained, behindPrev: i ? a[i - 1].points - d.points : null })),
      restTeams: teamRows(after.teams, before.teams)
        .filter((t) => !t.operator)
        .slice(0, 6)
        .map((t, i, a) => ({ team: t.team, points: t.points, gained: t.gained, behindPrev: i ? a[i - 1].points - t.points : null })),
    },
  };

  const dir = path.join(root, 'reel-out/daily', raceId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'base.json'), JSON.stringify(base));
  fs.writeFileSync(path.join(dir, 'context.json'), JSON.stringify(context, null, 2));
  console.log(dir);
  console.log(JSON.stringify({ ...context, final: context.final.slice(0, 5), standings: { drivers: context.standings.drivers.slice(0, 6), teams: context.standings.teams.slice(0, 4) } }, null, 2));
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);

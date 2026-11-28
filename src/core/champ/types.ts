import type { ModelArch } from '../../storage/types';
import type { AlgorithmId } from '../rl/algorithms';

/**
 * One car on the grid, for a whole season.
 *
 * An entry is the *driver*: it keeps its identity and its championship points
 * when its owner uploads better weights, exactly the way a real driver keeps
 * their points when the team brings an upgrade. The owner is the *team*.
 */
export interface ArenaEntry {
  id: string;
  /** Anonymous Firebase uid of the owner. Only used to enforce write access. */
  uid: string;
  /** Shown as the driver name - the model's name. */
  driver: string;
  /** Shown as the team name - the competitor who trained it. */
  team: string;
  gameId: string;
  algorithm: AlgorithmId;
  arch: ModelArch;
  obsVersion: number;
  /** Three-letter tag, the way F1 abbreviates drivers on a timing screen. */
  tag: string;
  /** When this driver first entered the championship. Gates retroactive rounds. */
  createdAt: number;
  /** Last weights upload. */
  updatedAt: number;
  /** Model id in the owner's private library, for their own reference. */
  modelId: string;
  /** Episodes of training behind the current weights - shown on the entry list. */
  episodes: number;
  /**
   * Legacy: an entry withdrawn back when withdrawal existed. Taking a car off
   * the grid deletes its entry now, so nothing sets this any more - it is still
   * honoured on read so a car withdrawn under the old rules stays off the grid
   * and reads as unregistered until its model is entered again.
   */
  retired?: boolean;
  /**
   * The car's setup (`racing/setup.ts`), saved with the model it was trained
   * on. Absent for the balanced car, and on entries from before setups, so an
   * entry only carries the field when it means something. Races use it from
   * `SETUP_ROUND`.
   */
  setup?: string;
}

/** An entry plus the weights frozen for one specific race. */
export interface RaceCar {
  entryId: string;
  weightsB64: string;
}

export type SessionKind = 'race' | 'heat' | 'final';

/** One session of a race day: a heat, a final, or the single race of a small grid. */
export interface SessionPlan {
  id: string;
  kind: SessionKind;
  /** In the reader's language - "Race", "Heat 2", "Semi-final 1", "Final". */
  name: string;
  /** Index of the elimination round this belongs to; the final is last. */
  round: number;
  /** Starting grid, in order. Empty for sessions fed by an earlier round. */
  grid: string[];
  /** How many cars go through to the next round. 0 for the final. */
  advance: number;
  /** Lights out, relative to the race day's start time. Races of one knockout stage share it. */
  offsetMs: number;
  /**
   * What the session's simulation is seeded with, on top of the card's seed.
   * It is the session's place in the day times the gap - which was its start
   * offset back when every session had a slot of its own - and it never changes,
   * so a stage moving to parallel starts cannot change any result.
   */
  seedMs: number;
}

export interface QualiLap {
  entryId: string;
  /** null when the car never completed a clean lap - it starts from the back. */
  bestLapMs: number | null;
  sectorsMs: (number | null)[];
  topSpeed: number;
}

/** Everything needed to reproduce a race day, byte for byte. */
export interface RaceCard {
  id: string;
  seasonId: string;
  round: number;
  name: string;
  trackId: string;
  laps: number;
  seed: number;
  /** Lights out for the first session. */
  startsAt: number;
  /** Entrants at lock time, without weights. */
  entries: ArenaEntry[];
  /** Grid-setting session, run at card creation. Ordered fastest first. */
  qualifying: QualiLap[];
  createdAt: number;
  /**
   * The car physics this round runs on. Absent on cards from before there was
   * more than one, which ran on version 1 - and a replay has to as well, or it
   * would no longer produce the result that was published.
   */
  physics?: number;
  /**
   * A fingerprint of the weights each car raced with (`weightsFingerprint`),
   * for spotting exact copies of another team's car. Absent on older cards.
   */
  fingerprints?: Record<string, string>;
}

export interface Finish {
  entryId: string;
  position: number;
  laps: number;
  /** Race time from lights out. null for a retirement. */
  totalMs: number | null;
  /** Behind the winner. null for the winner and for retirements. */
  gapMs: number | null;
  bestLapMs: number | null;
  bestSectorsMs: (number | null)[];
  lapTimesMs: number[];
  /** Position at the end of each completed lap, for the lap chart. */
  lapPositions: number[];
  topSpeed: number;
  overtakes: number;
  wallHits: number;
  carHits: number;
  lapsLed: number;
  status: 'finished' | 'dnf';
  /** Where the car started. */
  gridPos: number;
}

export interface SessionResult {
  sessionId: string;
  /** Starting order. Stored because heats decide the grids of later sessions. */
  grid: string[];
  classification: Finish[];
  fastestLap: { entryId: string; ms: number } | null;
}

export interface DayPlace {
  entryId: string;
  position: number;
  points: number;
  /** Which session decided this car's day. */
  eliminatedIn: string | null;
  status: 'finished' | 'dnf';
  /**
   * Covered enough of the winner's distance to be classified. Unclassified cars
   * keep their place in the order but score nothing.
   */
  classified: boolean;
}

export interface RaceResult {
  raceId: string;
  seasonId: string;
  computedAt: number;
  sessions: SessionResult[];
  /** The day's classification, points included. */
  places: DayPlace[];
  pole: string | null;
  fastestLap: { entryId: string; ms: number } | null;
}

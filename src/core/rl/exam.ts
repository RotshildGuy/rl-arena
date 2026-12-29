import { getGame } from '../games/registry';
import type { Env } from '../games/types';
import { MLP } from '../nn/mlp';

export interface ExamInit {
  gameId: string;
  /** The training environment's config: the exam is on the same track and distance. */
  config: Record<string, unknown>;
  /** The car setup the model drives on. */
  setup?: string;
  /** Layer sizes of the network being examined. */
  sizes: number[];
  /** Weights a continued model arrives with. They sit the first exam, and stand until something beats them. */
  incumbent?: Float32Array;
}

/**
 * The heats of one exam: four short runs alone, as in qualifying, then the full
 * distance alone and three times in traffic against copies of itself. Each has
 * its own small differences on the grid: a driver can be quick from one start
 * and never pull away from another. The seeds never change, so every version of
 * the model is asked exactly the same questions. The short ones come first,
 * because they are the quickest way to find out that a driver is stuck.
 */
const HEATS: ReadonlyArray<{ cars: number; seed: number; laps?: number }> = [
  { cars: 1, seed: 501, laps: 3 },
  { cars: 1, seed: 502, laps: 3 },
  { cars: 1, seed: 503, laps: 3 },
  { cars: 1, seed: 504, laps: 3 },
  { cars: 1, seed: 101 },
  { cars: 4, seed: 202 },
  { cars: 4, seed: 303 },
  { cars: 4, seed: 404 },
];

/** A parked car retires after this many steps - the championship's limit, not training's shorter one. */
const STUCK_LIMIT = 480;

/**
 * What a car that never sees the flag is charged, in ms per lap: far more than
 * any difference in pace between cars that do, so finishing always comes first.
 */
const DNF_LAP_MS = 120_000;

/** Failed exams in a row before a driver counts as stuck. One or two are the ordinary ups and downs of learning. */
const STUCK_EXAMS = 3;

/**
 * Remembers the best driver a model has been.
 *
 * DQN does not improve steadily. A model that finishes every race can, a few
 * thousand updates later, have forgotten one corner and finish none - and
 * saving whatever the network happened to be when the player pressed the button
 * meant that training for longer could hand back a worse car. So while a model
 * trains, copies of it sit an exam in the background: greedy, no exploration,
 * the race the championship will run. The weights saved are the ones that did best.
 *
 * It advances a few steps at a time beside training, so nothing ever pauses.
 */
export class Exam {
  /** Lower is better; Infinity until an exam has been completed. */
  bestCost = Infinity;
  /** Exams decided so far, including those stopped early. */
  taken = 0;

  /**
   * Whether the best is worth keeping unseen over the latest weights: every car
   * it drove saw the flag, or it is the model the player came in with. A best
   * that still fails to finish is an early, half-trained copy.
   */
  private proven: boolean;
  private dnfs = 0;
  /** Whether the best driver brought every car home in its own exam. */
  private bestFinished = false;
  /** Exams in a row in which a car never saw the flag. */
  private failures = 0;
  private best: Float32Array | null;
  private candidate: Float32Array | null = null;
  private readonly net: MLP;
  private readonly envs: Env<unknown>[];
  private readonly obs: Float32Array;
  private readonly actions: Int32Array;
  private readonly laps: number;
  private heat = 0;
  private cost = 0;

  constructor(init: ExamInit) {
    const game = getGame(init.gameId);
    this.net = new MLP({ sizes: init.sizes });
    this.obs = new Float32Array(game.spec.obsSize);
    this.actions = new Int32Array(Math.max(...HEATS.map((h) => h.cars)));
    this.laps = Math.max(1, Number(init.config.laps ?? 1));
    this.best = init.incumbent ? Float32Array.from(init.incumbent) : null;
    this.proven = this.best !== null;
    this.envs = HEATS.map((h) => {
      // Rewards play no part in the exam: it is judged the way a race is.
      const env = game.createEnv({ ...init.config, nCars: h.cars, laps: this.lapsOf(h), stuckLimit: STUCK_LIMIT }, {});
      if (init.setup) for (let i = 0; i < h.cars; i++) env.setAgentSetup?.(i, init.setup);
      return env;
    });
  }

  private lapsOf(h: { laps?: number }): number {
    return Math.min(this.laps, h.laps ?? Infinity);
  }

  /** The best weights so far, or null when nothing has been examined yet. */
  get bestWeights(): Float32Array | null {
    return this.best;
  }

  /** Advance by `steps` simulation steps, taking a fresh copy of the model whenever an exam starts. */
  advance(steps: number, current: () => Float32Array): void {
    for (let k = 0; k < steps; k++) {
      if (!this.candidate) this.begin(current);
      this.step();
    }
  }

  /**
   * Examine the model as it is right now, start to finish, and say what to save.
   * Early in training the model improves faster than the background exams come
   * round, and without this a short run would save a driver several minutes old.
   * Past `budgetMs` it gives up and answers from the exams already done.
   */
  settle(current: Float32Array, budgetMs = Infinity): Float32Array {
    const deadline = performance.now() + budgetMs;
    // A continued model that has not been examined yet goes first: it is the bar.
    if (this.best && this.bestCost === Infinity && !this.examine(this.best, deadline)) return this.best;
    if (!this.examine(current, deadline)) return this.pick(current);
    return this.best ?? current;
  }

  /**
   * The weights to go back to when the driver has got stuck, or null when it has
   * not. Only a driver that finished its whole exam is worth going back to: on
   * a circuit it has not learned yet, the best so far is no better place to be.
   * Asking resets the count, so a restored driver gets a fresh chance.
   */
  rescue(): Float32Array | null {
    if (this.failures < STUCK_EXAMS || !this.best || !this.bestFinished) return null;
    this.failures = 0;
    this.candidate = null;
    return this.best;
  }

  /** What to save without examining anything now: the best if it is proven, the latest otherwise. */
  pick(current: Float32Array): Float32Array {
    return this.best && this.proven ? this.best : current;
  }

  /** False when time ran out; the unfinished exam is dropped. */
  private examine(weights: Float32Array, deadline: number): boolean {
    this.start(weights);
    for (let n = 0; this.candidate; n++) {
      if (n % 64 === 0 && performance.now() >= deadline) {
        this.candidate = null;
        return false;
      }
      this.step();
    }
    return true;
  }

  private begin(current: () => Float32Array): void {
    // A continued model is examined as it arrived before anything can replace it.
    const incumbentFirst = this.best && this.bestCost === Infinity;
    this.start(incumbentFirst ? this.best! : current());
  }

  private start(weights: Float32Array): void {
    this.candidate = weights;
    this.net.setWeights(this.candidate);
    this.heat = 0;
    this.cost = 0;
    this.dnfs = 0;
    this.envs[0].reset(HEATS[0].seed);
  }

  private step(): void {
    const env = this.envs[this.heat];
    for (let i = 0; i < env.nAgents; i++) {
      if (env.isAgentDone(i)) continue;
      this.actions[i] = greedy(this.net.predict(env.observe(i, this.obs)));
    }
    if (!env.step(this.actions).allDone) return;

    for (let i = 0; i < env.nAgents; i++) this.cost += this.costOf(env, i);
    this.heat++;
    // Costs only add up, so a candidate already behind cannot win: move on to a newer one.
    const lost = this.cost >= this.bestCost;
    if (!lost && this.heat < HEATS.length) {
      this.envs[this.heat].reset(HEATS[this.heat].seed);
      return;
    }
    if (!lost) {
      this.proven = this.dnfs === 0 || this.candidate === this.best;
      this.best = this.candidate;
      this.bestCost = this.cost;
      this.bestFinished = this.dnfs === 0;
    }
    this.failures = lost && this.dnfs > 0 ? this.failures + 1 : 0;
    this.taken++;
    this.candidate = null;
  }

  /** Mean lap time for a car that saw the flag; for one that did not, a fine that shrinks with the laps it managed. */
  private costOf(env: Env<unknown>, i: number): number {
    const laps = env.score(i);
    const total = env.raceStats?.(i).totalMs ?? null;
    if (total !== null && laps > 0) return total / laps;
    this.dnfs++;
    return DNF_LAP_MS * (2 - Math.min(1, laps / this.lapsOf(HEATS[this.heat])));
  }
}

function greedy(q: Float32Array): number {
  let best = 0;
  for (let i = 1; i < q.length; i++) if (q[i] > q[best]) best = i;
  return best;
}

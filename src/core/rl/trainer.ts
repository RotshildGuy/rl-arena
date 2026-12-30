import type { Env, RewardConfig } from '../games/types';
import { t } from '../../i18n/dict';
import { getGame } from '../games/registry';
import { DqnAgent, type DqnHyper } from './dqn';
import { Exam } from './exam';
import type { EpisodeOutcome, Learner } from './learner';
import { TrainingSession } from './session';
import type { EpisodeStats, TrainerLike } from './trainerTypes';

export interface LearnerInit {
  gameId: string;
  hyper: Partial<DqnHyper>;
  seed: number;
  /** How many seats of the shared environment this learner drives. */
  seatCount: number;
  /** Continue an existing model instead of starting from scratch. */
  weights?: Float32Array;
  envSteps?: number;
  gradSteps?: number;
  episode?: number;
  /**
   * The race to examine the model on while it trains (`exam.ts`), so that what
   * is saved is the best driver it has been rather than the latest. Without it
   * the latest weights are saved.
   */
  exam?: { config: Record<string, unknown>; setup?: string };
}

/** Exam steps per training step: an exam every few thousand steps, for a few percent of the time. */
const EXAM_STEPS = 4;

/** A step taken a moment ago, still collecting the rewards that followed it (`DqnHyper.nStep`). */
interface Pending {
  obs: Float32Array;
  action: number;
  /** Discounted rewards so far, and what the state after them counts for. */
  reward: number;
  discount: number;
  next: Float32Array;
}

/**
 * Double DQN over one or more seats of a shared environment.
 *
 * Every seat it holds is steered by the *same* network, so a model driving two
 * cars collects two transitions per simulation step and learns to handle traffic
 * as a side effect.
 */
export class DqnLearner implements Learner {
  readonly algorithm = 'dqn' as const;
  readonly agent: DqnAgent;
  readonly seatCount: number;

  episode: number;
  readonly exam: Exam | null;
  /** Times training went back to the best driver because the current one was stuck. */
  rescues = 0;
  /** Per seat, the last few steps that are still collecting rewards, oldest first. */
  private readonly pending: Pending[][];

  /** Exponential moving average, so the loss line is readable. */
  lossEma = 0;

  constructor(init: LearnerInit) {
    const game = getGame(init.gameId);
    this.seatCount = init.seatCount;
    this.episode = init.episode ?? 0;
    this.agent = new DqnAgent(game.spec.obsSize, game.spec.actions.length, init.hyper, init.seed);
    this.pending = Array.from({ length: init.seatCount }, () => []);
    if (init.weights) this.agent.setWeights(init.weights);
    if (init.envSteps) this.agent.envSteps = init.envSteps;
    if (init.gradSteps) this.agent.gradSteps = init.gradSteps;
    this.exam = init.exam
      ? new Exam({
          gameId: init.gameId,
          config: init.exam.config,
          setup: init.exam.setup,
          sizes: [game.spec.obsSize, ...this.agent.hyper.hidden, game.spec.actions.length],
          incumbent: init.weights,
        })
      : null;
  }

  get envSteps(): number {
    return this.agent.envSteps;
  }

  get gradSteps(): number {
    return this.agent.gradSteps;
  }

  get epsilon(): number {
    return this.agent.epsilon;
  }

  beginEpisode(): void {}

  act(_slot: number, obs: Float32Array): number {
    return this.agent.act(obs);
  }

  observe(
    slot: number,
    obs: Float32Array,
    action: number,
    reward: number,
    nextObs: Float32Array,
    done: boolean,
  ): void {
    const { gamma, nStep } = this.agent.hyper;
    const queue = this.pending[slot];
    queue.push({ obs: Float32Array.from(obs), action, reward: 0, discount: 1, next: nextObs });
    for (const p of queue) {
      p.reward += p.discount * reward;
      p.discount *= gamma;
      p.next = nextObs;
    }
    if (done) this.flush(slot, true);
    else if (queue.length >= nStep) this.store(queue.shift()!);
  }

  private store(p: Pending, ended = false): void {
    this.agent.remember(p.obs, p.action, p.reward, p.next, ended, p.discount);
  }

  /** The episode is over for this seat: the steps still waiting go in with the rewards they have. */
  private flush(slot: number, ended: boolean): void {
    for (const p of this.pending[slot]) this.store(p, ended);
    this.pending[slot].length = 0;
  }

  afterStep(): void {
    const { trainEvery } = this.agent.hyper;
    for (let k = 0; k < trainEvery; k++) {
      const loss = this.agent.trainStep();
      if (loss !== null) this.lossEma = this.lossEma === 0 ? loss : this.lossEma * 0.99 + loss * 0.01;
    }
    if (!this.exam) return;
    this.exam.advance(EXAM_STEPS, () => this.agent.getWeights());
    // A driver that stops moving feeds itself nothing but standing still, and
    // more training only digs it in. Go on from the best one instead.
    const back = this.exam.rescue();
    if (back) {
      this.agent.restore(back);
      this.rescues++;
    }
  }

  endEpisode(o: EpisodeOutcome): EpisodeStats {
    // Cut short by the step limit, not finished: these still have a future.
    for (let i = 0; i < this.seatCount; i++) this.flush(i, false);
    let reward = 0;
    let score = 0;
    for (let i = 0; i < this.seatCount; i++) {
      reward += o.seatRewards[i];
      score += o.seatScores[i];
    }
    const stats: EpisodeStats = {
      episode: this.episode,
      bestLapMs: o.bestLapMs,
      bestRaceMs: o.bestRaceMs,
      reward: reward / this.seatCount,
      steps: o.steps,
      score: score / this.seatCount,
      epsilon: this.agent.epsilon,
      loss: this.lossEma,
      envSteps: this.agent.envSteps,
      gradSteps: this.agent.gradSteps,
    };
    this.episode++;
    return stats;
  }

  /** The best driver this model has been, or the network as it is until one has been proven. */
  getWeights(): Float32Array {
    const latest = this.agent.getWeights();
    return this.exam?.pick(latest) ?? latest;
  }

  weightsToSave(budgetMs?: number): Float32Array {
    const latest = this.agent.getWeights();
    return this.exam ? this.exam.settle(latest, budgetMs) : latest;
  }

  progressNote(episodeSteps: number): string {
    return t().algorithms.dqnNote(episodeSteps);
  }
}

export interface TrainerInit {
  gameId: string;
  config: Record<string, unknown>;
  rewards: RewardConfig;
  hyper: Partial<DqnHyper>;
  seed: number;
  weights?: Float32Array;
  envSteps?: number;
  gradSteps?: number;
  episode?: number;
  /** Save the best driver rather than the latest: see `LearnerInit.exam`. */
  exam?: boolean;
}

/**
 * Single-model DQN training: one session, one learner, every seat.
 *
 * Kept as its own class because the offline scripts and the benchmarks drive it
 * directly, and because "one model, all the cars" deserves a name.
 */
export class Trainer implements TrainerLike {
  readonly session: TrainingSession;
  readonly learner: DqnLearner;
  readonly gameId: string;
  readonly algorithm = 'dqn' as const;

  constructor(init: TrainerInit) {
    this.gameId = init.gameId;
    let learner!: DqnLearner;
    this.session = new TrainingSession({
      gameId: init.gameId,
      config: init.config,
      rewards: [init.rewards],
      seed: init.seed,
      makeLearner: (_slot, seats) => {
        learner = new DqnLearner({
          ...init,
          seatCount: seats.length,
          exam: init.exam ? { config: init.config } : undefined,
        });
        return learner;
      },
    });
    this.learner = learner;
  }

  get env(): Env<unknown> {
    return this.session.env;
  }

  get agent(): DqnAgent {
    return this.learner.agent;
  }

  get episode(): number {
    return this.learner.episode;
  }

  get envSteps(): number {
    return this.learner.envSteps;
  }

  get gradSteps(): number {
    return this.learner.gradSteps;
  }

  get epsilon(): number {
    return this.learner.epsilon;
  }

  getWeights(): Float32Array {
    return this.learner.getWeights();
  }

  progressNote(): string {
    return this.learner.progressNote(this.session.episodeSteps);
  }

  setRewards(rewards: RewardConfig): void {
    this.session.setRewards(0, rewards);
  }

  stepOnce(): EpisodeStats | null {
    const out = this.session.step();
    return out.length ? out[0].stats : null;
  }

  snapshot(): unknown {
    return this.session.snapshot();
  }
}

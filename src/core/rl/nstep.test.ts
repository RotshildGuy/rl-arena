import { describe, expect, it, vi } from 'vitest';
import { getGame } from '../games/registry';
import { DqnLearner } from './trainer';

const size = getGame('racing').spec.obsSize;
const obs = (v: number) => new Float32Array(size).fill(v);

function learner(seatCount = 1) {
  const l = new DqnLearner({ gameId: 'racing', hyper: { hidden: [4], bufferSize: 100, gamma: 0.5, nStep: 3 }, seed: 1, seatCount });
  const stored: Array<{ from: number; reward: number; to: number; discount: number }> = [];
  vi.spyOn(l.agent.buffer, 'push').mockImplementation((o, _a, reward, next, discount) => {
    stored.push({ from: o[0], reward, to: next[0], discount });
  });
  return { l, stored };
}

const outcome = { seatRewards: new Float32Array(2), seatScores: new Float32Array(2), bestLapMs: null, bestRaceMs: null, steps: 1 };

describe('n-step returns', () => {
  it('adds up discounted rewards before leaning on the estimate', () => {
    const { l, stored } = learner();
    for (let i = 0; i < 4; i++) l.observe(0, obs(i), 0, 1, obs(i + 1), false);
    expect(stored).toEqual([
      { from: 0, reward: 1.75, to: 3, discount: 0.125 },
      { from: 1, reward: 1.75, to: 4, discount: 0.125 },
    ]);
  });

  it('a retired car has no future after its last step', () => {
    const { l, stored } = learner();
    l.observe(0, obs(0), 0, 1, obs(1), false);
    l.observe(0, obs(1), 0, 4, obs(2), true);
    expect(stored).toEqual([
      { from: 0, reward: 3, to: 2, discount: 0 },
      { from: 1, reward: 4, to: 2, discount: 0 },
    ]);
  });

  it('an episode cut short still counts what comes next, and nothing leaks into the next one', () => {
    const { l, stored } = learner(2);
    l.observe(0, obs(0), 0, 1, obs(1), false);
    l.observe(1, obs(5), 0, 2, obs(6), false);
    l.endEpisode(outcome);
    expect(stored).toEqual([
      { from: 0, reward: 1, to: 1, discount: 0.5 },
      { from: 5, reward: 2, to: 6, discount: 0.5 },
    ]);
    l.observe(0, obs(8), 0, 1, obs(9), true);
    expect(stored[2]).toEqual({ from: 8, reward: 1, to: 9, discount: 0 });
  });
});

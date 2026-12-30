import { describe, expect, it } from 'vitest';
import { getGame } from '../games/registry';
import { MLP } from '../nn/mlp';
import { Exam } from './exam';
import { DqnLearner } from './trainer';

const spec = getGame('racing').spec;
const sizes = [spec.obsSize, 8, spec.actions.length];
const config = { ...getGame('racing').defaultConfig(), trackId: 'oval', laps: 1, maxSteps: 1500 };

/** A network that ignores what it sees and always takes one action. */
function always(action: number): Float32Array {
  const net = new MLP({ sizes });
  const w = new Float32Array(net.paramCount);
  w[w.length - spec.actions.length + action] = 1;
  return w;
}

/** Steers at the next gate: gas and left, right or straight by where it is. */
function driver(): Float32Array {
  const net = new MLP({ sizes });
  const w = new Float32Array(net.paramCount);
  const first = 8 * spec.obsSize + 8;
  w[0 * spec.obsSize + 11] = 1; // hidden 0: the gate is to the right
  w[1 * spec.obsSize + 11] = -1; // hidden 1: to the left
  w[first + 2 * 8 + 0] = 1;
  w[first + 0 * 8 + 1] = 1;
  w[w.length - spec.actions.length + 1] = 0.1;
  return w;
}

const PARKED = always(4);

describe('learning rate', () => {
  it('falls as a driver trains, stays there when it is continued, and never rises', () => {
    const at = (gradSteps: number, hyper = {}) =>
      new DqnLearner({ gameId: 'racing', hyper: { hidden: [8], bufferSize: 100, ...hyper }, seed: 1, seatCount: 1, gradSteps }).agent.learningRate;
    expect(at(0)).toBeCloseTo(5e-4);
    expect(at(100_000)).toBeCloseTo(5e-4, 8);
    expect(at(150_000)).toBeCloseTo(3e-4, 8);
    expect(at(5_000_000)).toBeCloseTo(1e-4, 8);
    expect(at(5_000_000, { lr: 5e-5 })).toBeCloseTo(5e-5, 8);
  });
});

describe('Exam', () => {
  const exam = (incumbent?: Float32Array) => new Exam({ gameId: 'racing', config, sizes, incumbent });

  it('prefers a car that gets round to one that never moves', () => {
    const e = exam();
    e.settle(PARKED);
    const parked = e.bestCost;
    expect(Array.from(e.settle(driver()))).toEqual(Array.from(driver()));
    expect(e.bestCost).toBeLessThan(parked);
  });

  it('never trades a good driver for a worse one', () => {
    const e = exam();
    e.settle(driver());
    expect(Array.from(e.settle(PARKED))).toEqual(Array.from(driver()));
    e.advance(20_000, () => PARKED);
    expect(Array.from(e.bestWeights!)).toEqual(Array.from(driver()));
  });

  it('a continued model stands until something beats it, even before its first exam', () => {
    expect(Array.from(exam(driver()).settle(PARKED))).toEqual(Array.from(driver()));
    expect(Array.from(exam(PARKED).settle(driver()))).toEqual(Array.from(driver()));
  });

  it('out of time, or in a hurry, keeps a proven driver and drops an unproven one', () => {
    const good = exam();
    good.settle(driver());
    expect(Array.from(good.settle(PARKED, 0))).toEqual(Array.from(driver()));
    const poor = exam();
    poor.settle(PARKED);
    expect(Array.from(poor.pick(driver()))).toEqual(Array.from(driver()));
    expect(Array.from(exam(driver()).settle(PARKED, 0))).toEqual(Array.from(driver()));
  });

  it('calls for a rescue after three failed exams in a row, not before, and once', () => {
    const e = exam();
    e.settle(driver());
    e.settle(PARKED);
    e.settle(PARKED);
    expect(e.rescue()).toBeNull();
    e.settle(driver());
    e.settle(PARKED);
    e.settle(PARKED);
    expect(e.rescue()).toBeNull();
    e.settle(PARKED);
    expect(Array.from(e.rescue()!)).toEqual(Array.from(driver()));
    expect(e.rescue()).toBeNull();
  });

  it('never goes back to a driver that could not finish itself', () => {
    const e = exam();
    for (let i = 0; i < 6; i++) e.settle(PARKED);
    expect(e.rescue()).toBeNull();
  });

  it('a stuck DQN learner goes back to its best driver and trains on from it', () => {
    const l = new DqnLearner({ gameId: 'racing', hyper: { hidden: [8], bufferSize: 100 }, seed: 1, seatCount: 1, weights: driver(), exam: { config } });
    l.weightsToSave();
    l.agent.setWeights(PARKED);
    for (let i = 0; i < 20_000 && l.rescues === 0; i++) l.afterStep();
    expect(l.rescues).toBe(1);
    expect(Array.from(l.agent.getWeights())).toEqual(Array.from(driver()));
  });

  it('gives the same verdict in the background and at once', () => {
    const a = exam();
    const b = exam();
    a.settle(driver());
    while (b.taken === 0) b.advance(1, driver);
    expect(b.bestCost).toBe(a.bestCost);
  });

  it('a DQN learner saves the driver it arrived with when training has broken it', () => {
    const l = new DqnLearner({ gameId: 'racing', hyper: { hidden: [8], bufferSize: 100 }, seed: 1, seatCount: 1, weights: driver(), exam: { config } });
    l.agent.setWeights(PARKED);
    expect(Array.from(l.weightsToSave())).toEqual(Array.from(driver()));
  });
});

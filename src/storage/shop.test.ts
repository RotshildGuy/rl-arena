import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShopDoc } from '../core/champ/shop';

/** One document in the cloud, with the rules that matter here. */
const cloud = vi.hoisted(() => ({
  doc: null as Record<string, unknown> | null,
  failReads: 0,
  refuseAll: false,
  reads: 0,
}));
vi.mock('./firebase', () => ({ firebaseConfigured: true }));
vi.mock('./cloudStatus', () => ({ cloudDisabled: () => false }));
vi.mock('./firebaseApp', () => ({ ensureApp: () => ({ db: {} }) }));
vi.mock('firebase/firestore', () => ({
  doc: () => ({}),
  getDoc: async () => {
    cloud.reads++;
    await new Promise((r) => setTimeout(r, 5));
    if (cloud.failReads > 0) {
      cloud.failReads--;
      throw Object.assign(new Error('offline'), { code: 'unavailable' });
    }
    const data = cloud.doc && structuredClone(cloud.doc);
    return { exists: () => data !== null, data: () => data };
  },
  setDoc: async (_: unknown, next: ShopDoc) => {
    await new Promise((r) => setTimeout(r, 5));
    const before = (cloud.doc?.gifts ?? []) as unknown[];
    const after = next.gifts ?? [];
    const kept = JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before);
    if (cloud.refuseAll || !kept || after.length > before.length + 1) {
      throw Object.assign(new Error('refused'), { code: 'permission-denied' });
    }
    cloud.doc = structuredClone(next) as unknown as Record<string, unknown>;
  },
}));

const bought = () => ({ purchases: ['color-navy'], equipped: { color: 'color-navy' }, updatedAt: 1 });

describe('the shop document', () => {
  let shop: typeof import('./shop');
  beforeEach(async () => {
    Object.assign(cloud, { doc: bought(), failReads: 0, refuseAll: false, reads: 0 });
    vi.resetModules();
    shop = await import('./shop');
  });

  it('is not emptied by a gift claimed when it could not be read', async () => {
    cloud.failReads = 1;
    expect(await shop.claimDailyGift('u')).toBeNull();
    expect(cloud.doc).toEqual(bought());
    // The next try claims, with everything still there.
    expect(await shop.claimDailyGift('u')).not.toBeNull();
    expect(cloud.doc).toMatchObject({ purchases: ['color-navy'], equipped: { color: 'color-navy' } });
    expect(cloud.doc!.gifts).toHaveLength(1);
  });

  it('gives one gift a day, and a team without a document gets one too', async () => {
    cloud.doc = null;
    expect(await shop.claimDailyGift('u')).not.toBeNull();
    expect(await shop.claimDailyGift('u')).toBeNull();
    expect(cloud.doc!.gifts).toHaveLength(1);
  });

  it('keeps both a claim and a purchase made at the same moment', async () => {
    for (const claimFirst of [true, false]) {
      cloud.doc = bought();
      const held = await shop.myShop('u');
      const buy = () => shop.saveShop('u', { ...held, purchases: [...held.purchases, 'number'] });
      await Promise.all(claimFirst ? [shop.claimDailyGift('u'), buy()] : [buy(), shop.claimDailyGift('u')]);
      expect(cloud.doc!.purchases).toEqual(['color-navy', 'number']);
      expect(cloud.doc!.gifts).toHaveLength(1);
    }
  });

  it('saves from a screen opened before another device claimed and bought', async () => {
    const held = await shop.myShop('u');
    const gift = { day: 1, at: 1, round: 41, raceId: 'S6-R041', seasonId: 'S6' };
    cloud.doc = { ...bought(), purchases: ['color-navy', 'emblem'], gifts: [gift] };
    const saved = await shop.saveShop('u', { ...held, equipped: {} });
    expect(saved).toMatchObject({ purchases: ['color-navy', 'emblem'], equipped: {}, gifts: [gift] });
    expect(cloud.doc).toMatchObject({ purchases: ['color-navy', 'emblem'], equipped: {}, gifts: [gift] });
  });

  it('dates what each write buys, once', async () => {
    const held = await shop.myShop('u');
    expect(await shop.ordersMade('u')).toBe(0);
    const one = await shop.saveShop('u', { ...held, purchases: ['color-navy', 'number', 'emblem'] });
    expect(one.orders).toEqual([{ at: one.updatedAt, items: ['number', 'emblem'] }]);
    // Saved again from the screen's old document: nothing new is bought, and nothing is dated twice.
    await shop.saveShop('u', { ...held, equipped: {} });
    await shop.claimDailyGift('u');
    expect(cloud.doc!.orders).toEqual(one.orders);
    expect(await shop.ordersMade('u')).toBe(1);
    const two = await shop.saveShop('u', { ...held, purchases: ['color-navy', 'color-red'] });
    expect(two.orders!.map((o) => o.items)).toEqual([['number', 'emblem'], ['color-red']]);
  });

  it('does not read back a save that was refused, and recovers afterwards', async () => {
    const held = await shop.myShop('u');
    cloud.refuseAll = true;
    await expect(shop.saveShop('u', { ...held, purchases: ['color-navy', 'number'] })).rejects.toThrow('refused');
    expect((await shop.getShop('u'))?.purchases).toEqual(['color-navy']);
    cloud.refuseAll = false;
    await shop.saveShop('u', { ...held, purchases: ['color-navy', 'number'] });
    expect(cloud.doc!.purchases).toEqual(['color-navy', 'number']);
  });

  it('says so when the clock is why a claim was refused', async () => {
    cloud.refuseAll = true;
    const date = (ms: number) => vi.stubGlobal('fetch', async () => ({ headers: new Headers({ date: new Date(Date.now() + ms).toUTCString() }) }));
    date(20 * 60_000);
    await expect(shop.claimDailyGift('u')).rejects.toThrow('device clock is off');
    date(0);
    expect(await shop.claimDailyGift('u')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('keeps a screen waiting, not empty, until the document is read', async () => {
    const real = setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    cloud.failReads = 2;
    const p = shop.myShop('u');
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((r) => real(r, 10));
    }
    expect(cloud.failReads).toBe(0);
    vi.useRealTimers();
    expect((await p).purchases).toEqual(['color-navy']);
  });
});

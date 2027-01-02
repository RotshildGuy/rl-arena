import { useEffect, useMemo, useState } from 'react';
import { betBook, type Bet, type BetBook } from '../core/champ/bets';
import { earnedCoins } from '../core/champ/coins';
import { normalizeShop, spent, spentBefore, type ShopDoc } from '../core/champ/shop';
import { settledResults } from '../core/champ/timing';
import { listMyBets, onBetsChanged } from '../storage/bets';
import { myShop } from '../storage/shop';
import { packKey, useSeenPacks } from './packsSeen';
import { useChampionship } from './useChampionship';

export interface MyBets {
  bets: Bet[];
  book: BetBook;
  /** Coins earned from racing, and from duplicates in opened packs. */
  earned: number;
  /** Earned minus everything spent in the shop. */
  budget: number;
  /** What there is to spend or bet right now. Coins in a pack not opened here yet are left out. */
  balance: number;
}

/**
 * This team's bets and its coins with them. `shopDoc`, when the caller holds
 * the team's shop document already (the shop, while buying), is used instead
 * of reading it again.
 */
export function useMyBets(shopDoc?: ShopDoc | null): MyBets | null {
  const { state } = useChampionship();
  const uid = state?.uid ?? '';
  const [bets, setBets] = useState<Bet[] | null>(null);
  const [shop, setShop] = useState<ShopDoc | null>(null);
  const [tick, setTick] = useState(0);
  const [minute, setMinute] = useState(() => Math.floor(Date.now() / 60_000));

  useEffect(() => onBetsChanged(() => setTick((t) => t + 1)), []);
  useEffect(() => {
    const id = setInterval(() => setMinute(Math.floor(Date.now() / 60_000)), 20_000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    void listMyBets(uid).then((b) => !cancelled && setBets(b));
    if (shopDoc === undefined) void myShop(uid).then((d) => !cancelled && setShop(normalizeShop(d)));
    return () => {
      cancelled = true;
    };
  }, [uid, tick, shopDoc]);

  const seen = useSeenPacks();
  const doc = shopDoc === undefined ? shop : shopDoc;
  return useMemo(() => {
    if (!state || !bets || !doc) return null;
    const now = Date.now();
    const settled = settledResults(state.cards, state.results, now);
    const earned = earnedCoins(uid, state.cards, settled, now, doc.gifts).total;
    const budget = earned - spent(doc.purchases);
    const book = betBook(bets, earned, spentBefore(doc), state.cards, settled, now);
    // The bets are checked against every coin, as the server checks them; only
    // the balance shown waits for the pack. Coins already spent on another
    // device, where it was opened, must not show as a debt here.
    const shown = earnedCoins(uid, state.cards, settled, now, doc.gifts, (g) => seen.has(packKey(uid, g))).total;
    const balance = budget + book.net;
    return { bets, book, earned, budget, balance: shown < earned ? Math.max(0, balance - (earned - shown)) : balance };
    // `minute`: odds and settlements move with the clock as race days finish.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, bets, doc, uid, minute, seen]);
}

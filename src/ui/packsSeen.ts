import { useEffect, useMemo, useState } from 'react';
import { normalizeShop } from '../core/champ/shop';
import { teamLocker, type GiftRecord } from '../core/champ/packs';
import { getShop, onShopChanged } from '../storage/shop';
import { useChampionship } from './useChampionship';

/**
 * Packs this browser has already watched being opened: the reveal is shown
 * once, the prizes are the team's either way. The packs screen, and the dot
 * that says a pack is waiting to be opened, both read it. So do the screens
 * that would give a pack away early: its prizes and its coins are not shown to
 * their owner until the pack is opened here.
 */
const SEEN_KEY = 'rl-arena-packs-seen';
const listeners = new Set<() => void>();

export const packKey = (uid: string, g: GiftRecord) => `${uid}:${g.day}`;

/** Opened since the page loaded: all there is where the browser refuses to store anything. */
const session = new Set<string>();

export function readSeen(): Set<string> {
  try {
    return new Set([...(JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]') as string[]), ...session]);
  } catch {
    return new Set(session);
  }
}

export function markSeen(keys: string[]): void {
  for (const k of keys) session.add(k);
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...new Set([...readSeen(), ...keys])]));
  } catch {
    // A private window: the reveal comes again next time, nothing else changes.
  }
  for (const fn of listeners) fn();
}

/** The packs opened in this browser, kept up to date. */
export function useSeenPacks(): Set<string> {
  const [seen, setSeen] = useState(readSeen);
  useEffect(() => {
    const fn = () => setSeen(readSeen());
    // Another tab may be the one where a pack is opened.
    const other = (e: StorageEvent) => {
      if (e.key === SEEN_KEY) fn();
    };
    listeners.add(fn);
    window.addEventListener('storage', other);
    return () => {
      listeners.delete(fn);
      window.removeEventListener('storage', other);
    };
  }, []);
  return seen;
}

/**
 * How many of this team's packs can be opened now and were not yet. A pack
 * still waiting for its lock does not count: there is nothing to do about it.
 */
export function useUnopenedPacks(): number {
  const { state } = useChampionship();
  const [gifts, setGifts] = useState<GiftRecord[]>([]);
  const seen = useSeenPacks();
  const uid = state?.uid ?? '';

  useEffect(() => {
    if (!uid) return;
    let gone = false;
    const read = () =>
      void getShop(uid).then((d) => {
        if (!gone) setGifts(normalizeShop(d).gifts ?? []);
      });
    read();
    const off = onShopChanged(read);
    return () => {
      gone = true;
      off();
    };
  }, [uid]);

  return useMemo(
    () => (state ? teamLocker(uid, gifts, state.cards).opened.filter((o) => !seen.has(packKey(uid, o.gift))).length : 0),
    [state, uid, gifts, seen],
  );
}

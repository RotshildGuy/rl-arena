import { normalizeShop, type ShopDoc } from '../core/champ/shop';
import { giftDay, giftPacks, newGift, packsOpen, type GiftRecord, type PackTypeId } from '../core/champ/packs';
import { firebaseConfigured } from './firebase';
import { cloudDisabled } from './cloudStatus';
import { ClockOffError, clockOff } from './clock';

/**
 * `shop/{uid}`: a team's purchases and what its car wears. Public to read,
 * because everybody's browser paints everybody's car; writable only by its
 * owner. Nothing in it is trusted - see `validLook`.
 */
const LOCAL_KEY = 'rl-arena-shop';
const EMPTY: ShopDoc = { purchases: [], equipped: {}, updatedAt: 0 };

function online(): boolean {
  return firebaseConfigured && !cloudDisabled();
}

async function fs() {
  const [firestore, { ensureApp }] = await Promise.all([import('firebase/firestore'), import('./firebaseApp')]);
  return { ...firestore, db: ensureApp().db };
}

const cache = new Map<string, Promise<ShopDoc | null>>();

/** The sample teams' shop documents, written by the dev server's `?demo` (`src/dev/demo.ts`). */
export const DEMO_SHOP_KEY = 'rl-arena-demo-shop';

export function getShop(uid: string): Promise<ShopDoc | null> {
  if (!online()) {
    try {
      if (import.meta.env.DEV && uid !== 'local') {
        const demo = JSON.parse(localStorage.getItem(DEMO_SHOP_KEY) ?? '{}') as Record<string, ShopDoc>;
        return Promise.resolve(demo[uid] ?? null);
      }
      const raw = localStorage.getItem(LOCAL_KEY);
      return Promise.resolve(uid === 'local' && raw ? (JSON.parse(raw) as ShopDoc) : null);
    } catch {
      return Promise.resolve(null);
    }
  }
  return readShop(uid).catch(() => null);
}

/** One team's document, or null when there is none. Throws when it could not be read: that is not an empty shop. */
function readShop(uid: string): Promise<ShopDoc | null> {
  let p = cache.get(uid);
  if (!p) {
    const reading = fs()
      .then(({ doc, getDoc, db }) => getDoc(doc(db, 'shop', uid)))
      .then((snap) => (snap.exists() ? (snap.data() as ShopDoc) : null));
    // A read that failed is not an answer: the next one asks again.
    reading.catch(() => cache.get(uid) === reading && cache.delete(uid));
    cache.set(uid, (p = reading));
  }
  return p;
}

/** This team's own document, read again. Throws when it could not be read, so nothing is ever saved over it by mistake. */
async function myShopNow(uid: string): Promise<ShopDoc> {
  if (!online()) return (await getShop(uid)) ?? { ...EMPTY };
  cache.delete(uid);
  return (await readShop(uid)) ?? { ...EMPTY };
}

const RETRY_MS = 4000;
const loading = new Map<string, Promise<ShopDoc>>();

/** The same for a screen: a failed read is tried again until it works, and the screen waits. */
export function myShop(uid: string): Promise<ShopDoc> {
  let p = loading.get(uid);
  if (!p) {
    const attempt = (): Promise<ShopDoc> =>
      myShopNow(uid).catch(() => new Promise<void>((r) => setTimeout(r, RETRY_MS)).then(attempt));
    p = attempt().finally(() => loading.delete(uid));
    loading.set(uid, p);
  }
  return p;
}

/** One write at a time: a claim and a purchase made together must not each write the document without the other. */
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

const listeners = new Set<() => void>();

/** Called after this team's shop document is written (a gift claimed, a look saved), so screens read it again. */
export function onShopChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const refused = (e: unknown) => (e as { code?: string })?.code === 'permission-denied';

/**
 * `next`, with anything `known` has that it lacks. A screen may hold a document
 * from before today's gift or a purchase on another device. Gifts and purchases
 * only ever grow, and the rules refuse a write that drops one. What is bought
 * in this write becomes a new order, dated now.
 */
function caughtUp(next: ShopDoc, known: ShopDoc | null): ShopDoc {
  const gifts = (known?.gifts?.length ?? 0) > (next.gifts?.length ?? 0) ? known!.gifts : next.gifts;
  const purchases = [...new Set([...(known?.purchases ?? []), ...next.purchases])];
  const before = (known?.orders?.length ?? 0) > (next.orders?.length ?? 0) ? known!.orders! : (next.orders ?? []);
  const items = purchases.filter((id) => !known?.purchases.includes(id));
  const at = Date.now();
  const orders = items.length ? [...before, { at, items }] : before.length ? before : undefined;
  // Through JSON, so a field cleared to undefined is dropped - Firestore refuses undefined.
  return JSON.parse(JSON.stringify({ ...next, gifts, purchases, orders, updatedAt: at })) as ShopDoc;
}

async function write(uid: string, next: ShopDoc): Promise<ShopDoc> {
  if (!online()) {
    const doc_ = caughtUp(next, await getShop(uid));
    localStorage.setItem(LOCAL_KEY, JSON.stringify(doc_));
    return doc_;
  }
  const { doc, setDoc, db } = await fs();
  const put = async (known: ShopDoc | null) => {
    const doc_ = caughtUp(next, known);
    await setDoc(doc(db, 'shop', uid), doc_);
    // Only once it is saved: what was refused must not be read back.
    cache.set(uid, Promise.resolve(doc_));
    return doc_;
  };
  try {
    return await put(await (cache.get(uid) ?? Promise.resolve(null)).catch(() => null));
  } catch (e) {
    if (!refused(e)) throw e;
    // The document may have moved on in another tab or device: once more, on top of what is there now.
    try {
      return await put(normalizeShop(await myShopNow(uid)));
    } catch (again) {
      if (refused(again) && (await clockOff())) throw new ClockOffError();
      throw again;
    }
  }
}

/** Saves the document and returns it as saved. Throws `ClockOffError` when the device's clock is why it was refused. */
export function saveShop(uid: string, next: ShopDoc): Promise<ShopDoc> {
  return inTurn(() => write(uid, next));
}

/** How many orders the team has made, read now: what a bet being placed names (`Bet.orders`). */
export function ordersMade(uid: string): Promise<number> {
  return inTurn(async () => normalizeShop(await myShopNow(uid)).orders?.length ?? 0);
}

/**
 * Today's gift pack (`core/champ/packs.ts`), if packs are on and it is not
 * claimed yet. Returns the claim written, or null. A second tab claiming the
 * same day is refused by the rules and returns null here, and so does a
 * document that could not be read: the next try, minutes later, claims it.
 * Throws only `ClockOffError`, which the player can do something about.
 */
export async function claimDailyGift(uid: string, now = Date.now()): Promise<{ gift: GiftRecord; type: PackTypeId } | null> {
  if (!uid || !packsOpen(now)) return null;
  const gift = newGift(now);
  let gifts: GiftRecord[];
  try {
    const claimed = await inTurn(async () => {
      const doc_ = normalizeShop(await myShopNow(uid));
      const before = doc_.gifts ?? [];
      if (before.some((g) => g.day >= giftDay(now))) return null;
      return write(uid, { ...doc_, gifts: [...before, gift] });
    });
    if (!claimed) return null;
    gifts = claimed.gifts ?? [];
  } catch (e) {
    if (e instanceof ClockOffError) throw e;
    return null;
  }
  for (const fn of listeners) fn();
  // Another tab's claim of the same day may be the one that stands: then there is nothing to announce here.
  const mine = giftPacks(gifts).find((p) => p.gift.day === gift.day && p.gift.at === gift.at);
  return mine ? { gift, type: mine.type } : null;
}

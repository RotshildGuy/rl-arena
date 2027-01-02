import { useEffect, useMemo, useRef, useState } from 'react';
import { PageSkeleton } from '../components/PageSkeleton';
import { useApp } from '../store';
import { useChampionship } from '../useChampionship';
import { earnedCoins } from '../../core/champ/coins';
import { useMyBets } from '../useBets';
import {
  ITEM_BY_ID,
  SHOP_ITEMS,
  SLOT_KINDS,
  defaultItems,
  emblemOf,
  normalizeShop,
  paintOf,
  spent,
  validNumber,
  type Equipped,
  type SlotKind,
  type ShopDoc,
  type ShopItem,
} from '../../core/champ/shop';
import { EMBLEM_COLORS, EMBLEM_SHAPES, EMBLEM_SYMBOLS, type Emblem } from '../../core/champ/emblem';
import type { ArenaEntry } from '../../core/champ/types';
import { TeamEmblem } from '../components/Livery';
import { Name } from '../components/Name';
import { settledResults } from '../../core/champ/timing';
import { teamColor, teamLook } from '../../core/champ/livery';
import { drawCarPreview, type CarLook } from '../../core/games/racing/render';
import { myShop, saveShop } from '../../storage/shop';
import { ClockOffError } from '../../storage/clock';
import { useT } from '../../i18n';
import { Celebration } from '../components/Celebration';
import { Icon } from '../components/Icon';
import { PageArt } from '../components/PageArt';
import { packKey, useSeenPacks, useUnopenedPacks } from '../packsSeen';
import { CarViewer, type CarView } from '../three/CarViewer';

/** In the order they are shown; titles and hints are in the dictionary (`shop.sections`). */
const SECTIONS: SlotKind[] = ['color', 'pattern', 'shape', 'secondary', 'wing', 'rim', 'helmet', 'smoke', 'celebration'];

/**
 * The shop: coins earned from races, spent on paint. Nothing here changes how
 * a car drives.
 *
 * Everything is shown, not named: colours are swatches, patterns are little
 * cars. Tapping something not yet owned puts it on the preview car first -
 * try as many as you like, then buy what is on the car in one go. What is
 * bought is drawn on track for everybody, and each browser checks it against
 * the coins the team has earned before painting it.
 */
export function Shop() {
  const words = useT();
  const s = words.shop;
  const { competitor, showToast, go } = useApp();
  const { state } = useChampionship();
  const unopened = useUnopenedPacks();
  const seen = useSeenPacks();
  const [doc, setDoc] = useState<ShopDoc | null>(null);
  const [trial, setTrial] = useState<Equipped>({});
  // What was tried last: a trail, a flame or smoke only shows from above.
  const [lastTried, setLastTried] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const uid = state?.uid ?? '';

  useEffect(() => {
    if (!uid) return;
    // Through the same check every other reader uses: a document of the wrong
    // shape is an empty shop, not a crash.
    void myShop(uid).then((d) => setDoc(normalizeShop(d)));
  }, [uid]);

  const mine = useMyBets(doc);
  const wallet = useMemo(() => {
    if (!state || !doc) return null;
    const now = Date.now();
    return earnedCoins(uid, state.cards, settledResults(state.cards, state.results, now), now, doc.gifts, (g) => seen.has(packKey(uid, g)));
  }, [state, uid, doc, seen]);

  if (!state || !wallet || !doc || !mine) return <PageSkeleton variant="cards" />;

  // The team's cars on the grid, oldest first: the order numbers are dealt in.
  const myCars: ArenaEntry[] = state.entries
    .filter((e) => e.uid === uid && !e.retired)
    .sort((a, b) => a.createdAt - b.createdAt);

  // Bets count too: won coins can be spent, coins on an open bet cannot.
  const balance = mine.balance;
  const owned = new Set(doc.purchases);
  // A pack prize is not the shop's: it is won in a pack and worn from the garage's design screen.
  // The paint a team's name already gives its car is its own: shown as owned, never sold.
  const team0 = competitor || 'הקבוצה שלי';
  const defaults = defaultItems(team0);
  const isDefault = (item: ShopItem) => defaults[item.kind as SlotKind] === item.id;
  const has = (id: string) => {
    const it = ITEM_BY_ID.get(id);
    return !it?.pack && ((it?.price ?? 0) === 0 || owned.has(id) || (!!it && isDefault(it)));
  };
  // A retired item is shown only to a team that already owns it; a prize is never on sale.
  const onSale = (item: ShopItem) => !item.pack && (!item.retired || owned.has(item.id));
  const sections = SECTIONS.filter((kind) => SHOP_ITEMS.some((i) => i.kind === kind && onSale(i)));
  // A seed for the colour and look, not shown: the same in every language.
  const team = competitor || 'הקבוצה שלי';

  // What the preview shows: what is on the car, with whatever is being tried on top.
  const wearing: Equipped = { ...doc.equipped, ...trial };
  const base = teamLook(team, '');
  const paint = paintOf(wearing);
  const previewColor = paint.color ?? teamColor(team);
  // The sample car wears the number of the team's first car, if it has one.
  const firstNumber = myCars.length ? wearing.numbers?.[myCars[0].id] : undefined;
  const previewLook: CarLook = { ...base, ...paint.look, ...(firstNumber ? { number: firstNumber } : {}) };

  // The items being tried that still have to be paid for.
  const toBuy = [
    ...SLOT_KINDS.map((k) => trial[k]).filter((id): id is string => !!id && !has(id) && !ITEM_BY_ID.get(id)?.pack),
    ...(trial.number !== undefined && !owned.has('number') ? ['number'] : []),
    ...(trial.emblem !== undefined && !owned.has('emblem') ? ['emblem'] : []),
  ];
  const cost = toBuy.reduce((s, id) => s + (ITEM_BY_ID.get(id)?.price ?? 0), 0);

  const persist = async (next: ShopDoc, done: string) => {
    setBusy(true);
    setError(null);
    try {
      setDoc(await saveShop(uid, next));
      setTrial({});
      showToast(done);
    } catch (e) {
      const code = (e as { code?: string })?.code;
      setError(
        e instanceof ClockOffError
          ? s.clockOff
          : code === 'permission-denied'
          ? s.denied
          : s.saveFailed,
      );
    } finally {
      setBusy(false);
    }
  };

  /** A tap: put an owned item straight on the car, try on one that is not. */
  const tap = (item: ShopItem, kind: SlotKind) => {
    if (isDefault(item)) {
      // The team's own paint: going back to the default, which nobody else's check could object to.
      const rest = { ...trial };
      delete rest[kind];
      setTrial(rest);
      if (doc.equipped[kind] !== undefined) reset(kind);
      return;
    }
    if (has(item.id)) {
      const equipped = { ...doc.equipped, [kind]: item.id };
      const rest = { ...trial };
      delete rest[kind];
      setTrial(rest);
      void persist({ ...doc, equipped: { ...equipped, ...pickOwned(rest, has) } }, s.onCar(item.label));
      return;
    }
    if (item.retired) return;
    setTrial({ ...trial, [kind]: item.id });
    setLastTried(kind);
  };

  const reset = (kind: SlotKind) => {
    const equipped = { ...doc.equipped };
    delete equipped[kind];
    void persist({ ...doc, equipped }, s.backToDefault);
  };

  const buyAll = () => {
    if (cost > balance) return;
    void persist({ ...doc, purchases: [...doc.purchases, ...toBuy], equipped: { ...doc.equipped, ...trial } }, s.bought);
  };

  return (
    <>
      <div className="toolbar">
        <PageArt kind="shop" />
        <div className="title">
          <h1 className="display">{s.title}</h1>
          <div className="muted small">{s.intro}</div>
        </div>
        <div className="actions">
          <button className="small has-dot" onClick={() => go('packs')}>
            <Icon name="gift" /> {words.packShop.toPacks}
            {unopened > 0 && <span className="notify-dot" role="img" aria-label={words.packShop.unopened(unopened)} />}
          </button>
          <span className="pill" style={{ fontSize: 15 }}>
            <Coin /> <span className="mono" style={{ fontWeight: 800 }}>{balance}</span> {s.coins}
          </span>
        </div>
      </div>

      <div className="shop-layout">
        {/* The car first, and pinned while scrolling: every tap below changes it. */}
        <div className="shop-preview card notched">
          <Preview color={previewColor} look={previewLook} prefer={lastTried && MOVING.has(lastTried) ? 'top' : '3d'} />

          {toBuy.length > 0 ? (
            <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
              <span className="small">
                {s.trying} <b>{toBuy.map((id) => ITEM_BY_ID.get(id)?.label).join(' · ')}</b>
              </span>
              <div style={{ flex: 1 }} />
              <button className="ghost small" disabled={busy} onClick={() => setTrial({})}>
                {s.cancel}
              </button>
              <button className="primary small" disabled={busy || cost > balance} onClick={buyAll}>
                {cost > balance ? (
                  s.missing(cost - balance)
                ) : (
                  <>
                    {s.buy} <Coin /> {cost}
                  </>
                )}
              </button>
            </div>
          ) : (
            <div className="small muted" style={{ marginTop: 8 }}>
              {s.tapToTry}
            </div>
          )}
          {error && (
            <div className="small" style={{ color: 'var(--warn)', marginTop: 8 }}>
              {error}
            </div>
          )}
        </div>

        <div className="grid">
          {sections.map((kind) => (
            <div className="card notched" key={kind}>
              <div className="head">
                <div className="eyebrow">{s.sections[kind].title}</div>
                <div className="fill" />
                {doc.equipped[kind] !== undefined && (
                  <button className="ghost small" disabled={busy} onClick={() => reset(kind)}>
                    {s.default}
                  </button>
                )}
              </div>
              {s.sections[kind].hint && (
                <div className="muted small" style={{ marginBottom: 10 }}>
                  {s.sections[kind].hint}
                </div>
              )}
              <div className="swatches">
                {SHOP_ITEMS.filter((i) => i.kind === kind && onSale(i)).map((item) => (
                  <Swatch
                    key={item.id}
                    item={item}
                    owned={has(item.id)}
                    on={wearing[kind] === item.id || (wearing[kind] === undefined && isDefault(item))}
                    trying={trial[kind] === item.id}
                    previewColor={previewColor}
                    previewLook={previewLook}
                    onTap={() => tap(item, kind)}
                  />
                ))}
              </div>
            </div>
          ))}

          <div className="card notched">
            <div className="eyebrow" style={{ marginBottom: 8 }}>
              {s.number}
            </div>
            {owned.has('number') && myCars.length > 0 ? (
              <CarNumbers
                cars={myCars}
                numbers={doc.equipped.numbers ?? {}}
                busy={busy}
                onSave={(id, n) => {
                  const numbers = { ...doc.equipped.numbers };
                  if (n === undefined) delete numbers[id];
                  else numbers[id] = n;
                  void persist({ ...doc, equipped: { ...doc.equipped, numbers } }, n ? s.numberOn(n) : s.noNumber);
                }}
              />
            ) : (
              <NumberPicker
                owned={owned.has('number')}
                price={ITEM_BY_ID.get('number')!.price}
                value={wearing.number}
                busy={busy}
                onTry={(n) => setTrial({ ...trial, number: n })}
                onSave={(n) =>
                  void persist({ ...doc, equipped: { ...doc.equipped, number: n } }, n ? s.numberOn(n) : s.noNumber)
                }
              />
            )}
            {owned.has('number') && myCars.length === 0 && (
              <div className="small muted" style={{ marginTop: 6 }}>
                {s.noCarsYet}
              </div>
            )}
          </div>

          <div className="card notched">
            <div className="head">
              <div className="eyebrow">{s.emblem}</div>
              <div className="fill" />
              {owned.has('emblem') && doc.equipped.emblem && (
                <button
                  className="ghost small"
                  disabled={busy}
                  onClick={() => {
                    const equipped = { ...doc.equipped };
                    delete equipped.emblem;
                    void persist({ ...doc, equipped }, s.emblemOff);
                  }}
                >
                  {s.remove}
                </button>
              )}
            </div>
            <EmblemBuilder
              value={trial.emblem ?? emblemOf(doc.equipped)}
              onChange={(emblem) => setTrial({ ...trial, emblem })}
            />
            <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
              <span className="small muted" style={{ flex: 1 }}>
                {owned.has('emblem') ? s.emblemWhere : s.emblemTry(ITEM_BY_ID.get('emblem')!.price)}
              </span>
              {owned.has('emblem') && (
                <button
                  className="small"
                  disabled={busy || (!trial.emblem && !!doc.equipped.emblem)}
                  onClick={() => {
                    const emblem = trial.emblem ?? emblemOf(doc.equipped);
                    const rest = { ...trial };
                    delete rest.emblem;
                    setTrial(rest);
                    void persist({ ...doc, equipped: { ...doc.equipped, emblem } }, s.emblemOn);
                  }}
                >
                  {s.save}
                </button>
              )}
            </div>
          </div>

          {/* Folded: the balance is in the header; the sums behind it are a tap away. */}
          <details className="card notched fold">
            <summary className="eyebrow">{s.earned}</summary>
            {wallet.breakdown.length === 0 && (
              <div className="muted small">
                {s.noCoins}
              </div>
            )}
            {wallet.breakdown.map((e, i) => (
              <div className="row small" key={i} style={{ padding: '3px 0' }}>
                <span>{e.label}</span>
                <div style={{ flex: 1 }} />
                <span className="mono">+{e.coins}</span>
              </div>
            ))}
            {doc.purchases.length > 0 && (
              <div className="row small" style={{ padding: '3px 0', borderTop: '1px solid var(--line)', marginTop: 4 }}>
                <span className="muted">{s.spent}</span>
                <div style={{ flex: 1 }} />
                <span className="mono muted">-{spent(doc.purchases)}</span>
              </div>
            )}
            {mine.bets.length > 0 && (
              <div className="row small" style={{ padding: '3px 0' }}>
                <span className="muted">{s.bets(mine.book.atStake)}</span>
                <div style={{ flex: 1 }} />
                <span className="mono muted">
                  {mine.book.net >= 0 ? '+' : ''}
                  {mine.book.net}
                </span>
              </div>
            )}
            <button className="small" style={{ marginTop: 8 }} onClick={() => go('bets')}>
              <Icon name="dice" /> {words.bets.open}
            </button>
          </details>
        </div>
      </div>
    </>
  );
}

/** Of the items being tried, the ones already owned (they can go on the car with a tap). */
function pickOwned(trial: Equipped, has: (id: string) => boolean): Equipped {
  const out: Equipped = {};
  for (const k of SLOT_KINDS) {
    const id = trial[k];
    if (id && has(id)) out[k] = id;
  }
  return out;
}

/**
 * One item, shown rather than named: a colour as a swatch, a pattern as a
 * small car wearing it, drift smoke as a puff. The name is in the tooltip and
 * for screen readers; the price sits under it until it is bought.
 */
function Swatch({
  item,
  owned,
  on,
  trying,
  previewColor,
  previewLook,
  onTap,
}: {
  item: ShopItem;
  owned: boolean;
  on: boolean;
  trying: boolean;
  previewColor: string;
  previewLook: CarLook;
  onTap(): void;
}) {
  const s = useT().shop;
  return (
    <button
      className={`swatch ${on ? 'on' : ''} ${trying ? 'trying' : ''}`}
      onClick={onTap}
      title={`${item.label}${owned ? '' : s.price(item.price)}`}
      aria-label={item.label}
      aria-pressed={on}
    >
      {item.kind === 'pattern' ? (
        <MiniCar color={previewColor} look={{ ...previewLook, pattern: item.value as CarLook['pattern'], number: undefined, emblem: undefined }} />
      ) : item.kind === 'shape' ? (
        <MiniCar color={previewColor} look={{ ...previewLook, shape: item.value as CarLook['shape'], number: undefined, emblem: undefined }} />
      ) : item.kind === 'celebration' ? (
        <span className="swatch-dot party">
          <Celebration fit kind={item.value as NonNullable<CarLook['celebration']>} colors={[previewColor, previewLook.secondary ?? '']} />
        </span>
      ) : item.kind === 'smoke' ? (
        <span className="swatch-dot smoke" style={{ background: `radial-gradient(circle, ${item.value.replace(/[\d.]+\)$/, '0.95)')}, transparent 70%)` }} />
      ) : (
        <span className="swatch-dot" style={{ background: item.value }} />
      )}
      <span className="swatch-price">
        {owned ? (
          on ? <Icon name="check" size={14} /> : ''
        ) : (
          <>
            <Coin /> {item.price}
          </>
        )}
      </span>
    </button>
  );
}

function MiniCar({ color, look }: { color: string; look: CarLook }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.round(c.clientWidth * dpr);
    c.height = Math.round(c.clientHeight * dpr);
    drawCarPreview(c.getContext('2d')!, color, look, null);
  }, [color, look.pattern, look.secondary, look.helmet, look.shape, look.wing, look.rim]);
  return <canvas ref={ref} className="swatch-car" />;
}

/**
 * The sample car. A celebration being tried or worn plays over it whenever it
 * changes, and again on a tap.
 */
function Preview({ color, look, prefer }: { color: string; look: CarLook; prefer: CarView }) {
  const again = useT().shop.celebrateAgain;
  const [play, setPlay] = useState(0);
  const car = <CarViewer color={color} look={look} prefer={prefer} />;
  if (!look.celebration) return car;
  return (
    <div className="shop-party">
      {car}
      <Celebration key={look.celebration} kind={look.celebration} colors={[color, look.secondary ?? '']} play={play} />
      <button className="ghost small shop-party-again" onClick={() => setPlay((n) => n + 1)}>
        {again}
      </button>
    </div>
  );
}

/** What only shows while the car moves, and so only in the view from above. */
const MOVING = new Set(['trail', 'flame', 'smoke']);

function NumberPicker({
  owned,
  price,
  value,
  busy,
  onTry,
  onSave,
}: {
  owned: boolean;
  price: number;
  value: number | undefined;
  busy: boolean;
  onTry(n: number | undefined): void;
  onSave(n: number | undefined): void;
}) {
  const s = useT().shop;
  const [draft, setDraft] = useState(String(value ?? ''));
  const n = Number(draft);
  const ok = Number.isInteger(n) && n >= 1 && n <= 99;
  return (
    <>
      <div className="row" style={{ gap: 8 }}>
        <input
          type="number"
          min={1}
          max={99}
          value={draft}
          placeholder="1-99"
          onChange={(e) => {
            setDraft(e.target.value);
            const v = Number(e.target.value);
            // Typing a number shows it on the car straight away, bought or not.
            onTry(Number.isInteger(v) && v >= 1 && v <= 99 ? v : undefined);
          }}
          style={{ width: 100 }}
          aria-label={s.numberLabel}
        />
        {owned && (
          <button className="small" disabled={busy || !ok || n === value} onClick={() => onSave(n)}>
            {s.save}
          </button>
        )}
        {owned && value !== undefined && (
          <button className="ghost small" disabled={busy} onClick={() => onSave(undefined)}>
            {s.remove}
          </button>
        )}
      </div>
      <div className="small muted" style={{ marginTop: 6 }}>
        {owned ? s.numberWhere : s.numberTry(price)}
      </div>
    </>
  );
}

/**
 * A number for each of the team's cars. They share the team's colour, so the
 * number is how anybody tells them apart - and two cars may not wear the same.
 */
export function CarNumbers({
  cars,
  numbers,
  busy,
  onSave,
}: {
  cars: ArenaEntry[];
  numbers: Record<string, number>;
  busy: boolean;
  onSave(id: string, n: number | undefined): void;
}) {
  const s = useT().shop;
  return (
    <>
      {cars.map((car) => (
        <CarNumberRow
          key={car.id}
          car={car}
          value={numbers[car.id]}
          taken={new Set(Object.entries(numbers).filter(([id]) => id !== car.id).map(([, n]) => n))}
          busy={busy}
          onSave={(n) => onSave(car.id, n)}
        />
      ))}
      <div className="small muted" style={{ marginTop: 6 }}>
        {s.numberWhere}
      </div>
    </>
  );
}

function CarNumberRow({
  car,
  value,
  taken,
  busy,
  onSave,
}: {
  car: ArenaEntry;
  value: number | undefined;
  taken: Set<number>;
  busy: boolean;
  onSave(n: number | undefined): void;
}) {
  const s = useT().shop;
  const [draft, setDraft] = useState(String(value ?? ''));
  const n = Number(draft);
  const clash = validNumber(n) && taken.has(n);
  return (
    <div style={{ marginBottom: 8 }}>
      <div className="row" style={{ gap: 8 }}>
        <span className="small" style={{ flex: 1, minWidth: 0 }}>
          {s.numberFor} <b><Name>{car.driver}</Name></b>
        </span>
        <input
          type="number"
          min={1}
          max={99}
          value={draft}
          placeholder="1-99"
          onChange={(e) => setDraft(e.target.value)}
          style={{ width: 80 }}
          aria-label={`${s.numberFor} ${car.driver}`}
        />
        <button className="small" disabled={busy || !validNumber(n) || clash || n === value} onClick={() => onSave(n)}>
          {s.save}
        </button>
        {value !== undefined && (
          <button className="ghost small" disabled={busy} onClick={() => { setDraft(''); onSave(undefined); }}>
            {s.remove}
          </button>
        )}
      </div>
      {clash && (
        <div className="small" style={{ color: 'var(--warn)', marginTop: 4 }}>
          {s.numberTaken}
        </div>
      )}
    </div>
  );
}

/**
 * The emblem builder: a shape, a symbol and two colours, each a row of
 * swatches. Every choice shows on the preview car straight away.
 */
function EmblemBuilder({ value, onChange }: { value: Emblem; onChange(e: Emblem): void }) {
  const s = useT().shop;
  return (
    <div className="emblem-builder">
      <div className="emblem-big">
        <TeamEmblem emblem={value} size={72} title={s.emblem} />
      </div>
      <div className="emblem-rows">
        <div className="tiny dim">{s.emblemShape}</div>
        <div className="swatches">
          {Object.keys(EMBLEM_SHAPES).map((shape) => (
            <button
              key={shape}
              className={`swatch ${value.shape === shape ? 'on' : ''}`}
              aria-pressed={value.shape === shape}
              aria-label={s.emblemShapes[shape] ?? shape}
              title={s.emblemShapes[shape] ?? shape}
              onClick={() => onChange({ ...value, shape })}
            >
              <TeamEmblem emblem={{ ...value, shape }} size={30} />
            </button>
          ))}
        </div>
        <div className="tiny dim">{s.emblemSymbol}</div>
        <div className="swatches">
          {Object.keys(EMBLEM_SYMBOLS).map((symbol) => (
            <button
              key={symbol}
              className={`swatch ${value.symbol === symbol ? 'on' : ''}`}
              aria-pressed={value.symbol === symbol}
              aria-label={s.emblemSymbols[symbol] ?? symbol}
              title={s.emblemSymbols[symbol] ?? symbol}
              onClick={() => onChange({ ...value, symbol })}
            >
              <TeamEmblem emblem={{ ...value, symbol }} size={30} />
            </button>
          ))}
        </div>
        {(['fg', 'bg'] as const).map((part) => (
          <div key={part}>
            <div className="tiny dim">{part === 'fg' ? s.emblemFg : s.emblemBg}</div>
            <div className="swatches">
              {EMBLEM_COLORS.map((c) => {
                // A symbol in its own background colour would vanish.
                const other = part === 'fg' ? value.bg : value.fg;
                return (
                  <button
                    key={c}
                    className={`swatch ${value[part] === c ? 'on' : ''}`}
                    aria-pressed={value[part] === c}
                    aria-label={c}
                    disabled={c === other}
                    onClick={() => onChange({ ...value, [part]: c })}
                  >
                    <span className="swatch-dot" style={{ background: c }} />
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * A coin, drawn rather than typed: the coin emoji is recent enough that plenty
 * of phones and Windows machines still show it as an empty box.
 */
export function Coin() {
  return <span className="coin" aria-hidden="true" />;
}

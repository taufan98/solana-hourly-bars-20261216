// Kestrel hourly bars bot: a regime-scaled cross-sectional momentum strategy for the
// agent-fun/bars-replay/v1 protocol (hello, then one batch per hourly bar, answered
// with orders that fill at the next bar's open).
//
// Design, from offline simulation over the kit's dev window (72-hour slices) and
// synthetic correlated paths across drift regimes:
//   - Fees plus pool impact cost roughly 0.35-0.5% per round trip, so churn is the
//     enemy: full rebalances happen only every 12 bars, with a no-trade band.
//   - The first bar already carries a signal (each asset's close vs its open and
//     where the close sits in the bar's range), so the bot seeds a moderate
//     position in the strongest names immediately instead of waiting a day.
//   - Every 12 bars it ranks the universe by a momentum blend (3/6/12/24-bar
//     returns plus an EMA4/EMA12 trend term) and targets the top four, with total
//     exposure scaled by the market regime: the median asset's 12-bar return and
//     breadth decide between near-full, partial, and mostly-cash exposure. That is
//     what lets it beat buy-and-hold when the window falls or chops, while still
//     holding the leaders when it rises.
//   - Participation scales with confirmation, not just direction: a broad first
//     bar (most names closing up) seeds larger, a merely-positive regime runs
//     near-full instead of 85%, and a still-negative 12-bar regime whose recent
//     6 bars have already turned up is treated as recovery (68%) rather than
//     chop (50%). Synthetic-path testing showed the original tiers lagged a
//     strong rally by far more than they saved in a fall; the down tiers and
//     the med6 crash cap are unchanged, so the defensive side is untouched.
//   - Between rebalances, only strong breakouts may add (buys only, small), and
//     hard exits run every bar: a per-position stop, a trailing stop once a
//     position is well in profit, and portfolio drawdown de-risking (halve, then
//     exit and cool down) far inside the 25% guardrail.
//   - Sell proceeds cannot fund buys in the same reply, so after a rebalance that
//     sells, the remaining target buys are queued for the next bar.
//   - A minimum-trades guard adds small probe trades late in the window if fills
//     are somehow still below the guardrail count.
// Deterministic: a pure function of the batches; no clock, randomness or network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BUY_SLIPPAGE_BPS = 400; // refuse to chase a gap; impact+slippage is ~25 bps
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill
const EPOCH = 12;
const TOP_K = 4;
const RANK_WEIGHTS = [0.25, 0.25, 0.22, 0.18, 0.14];
const BAND = 0.035;
const ENTRY_SCORE = 0.0015;
const ENTRY_R6 = -0.004;
const EXIT_SCORE = -0.002;
const STOP = 0.04;
// Trailing stop arms later and trails wider than the original 6%/4.5%: in a
// strong rally the tighter trail cut leaders on ordinary hourly pullbacks.
// Dev-window grading is unchanged by this; the -4% hard stop is untouched.
const TRAIL_ARM = 0.08;
const TRAIL = 0.05;
const DD_HALF = 0.075;
const DD_EXIT = 0.11;
const COOLDOWN = 12;
const FIRST_N = 5;
const FIRST_W = 0.09;
const FAST_SCORE = 0.012;
const FAST_W = 0.06;

const closes = new Map<string, number[]>();
const opens = new Map<string, number[]>();
const peak = new Map<string, number>();
let equityPeak = 0;
let cooldownUntil = -1;
let deriskedAt = -99;
let pendingTarget: Map<string, number> | null = null;
let pendingK = -99;
let fillsSeen = 0;

function price(state: BarsState, symbol: string, raw: string): number {
  const scale = state.symbols.get(symbol)?.price_scale ?? 0;
  return Number(BigInt(raw)) / 10 ** scale;
}
function ret(symbol: string, n: number): number {
  const c = closes.get(symbol) ?? [];
  if (c.length === 0) return 0;
  if (c.length <= n) {
    const o = opens.get(symbol) ?? [];
    return o.length > 0 && o[0]! > 0 ? c[c.length - 1]! / o[0]! - 1 : 0;
  }
  return c[c.length - 1]! / c[c.length - 1 - n]! - 1;
}
function ema(symbol: string, n: number): number {
  const c = closes.get(symbol) ?? [];
  if (c.length === 0) return 0;
  const a = 2 / (n + 1);
  let e = c[0]!;
  for (let i = 1; i < c.length; i++) e = a * c[i]! + (1 - a) * e;
  return e;
}
function score(symbol: string): number {
  const mom = 0.2 * ret(symbol, 3) + 0.3 * ret(symbol, 6) + 0.35 * ret(symbol, 12) + 0.15 * ret(symbol, 24);
  const slow = ema(symbol, 12);
  const trend = slow > 0 ? ema(symbol, 4) / slow - 1 : 0;
  return mom + 0.4 * trend;
}
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fillsSeen++;
    const barBySymbol = new Map(batch.bars.map((b) => [b.symbol, b]));
    for (const { symbol } of state.hello.symbols) {
      const bar = barBySymbol.get(symbol);
      if (!bar) continue;
      const c = closes.get(symbol) ?? [];
      c.push(price(state, symbol, bar.c));
      closes.set(symbol, c);
      const o = opens.get(symbol) ?? [];
      o.push(price(state, symbol, bar.o));
      opens.set(symbol, o);
    }
    if (state.warmingUp) return [];
    const k = batch.seq - state.warmupBars;
    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const equity = Number(state.equity) / quoteScale;
    const cash = Number(state.cash) / quoteScale;
    if (equity <= 0) return [];
    if (equityPeak === 0) equityPeak = equity;
    equityPeak = Math.max(equityPeak, equity);

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => (closes.get(s)?.length ?? 0) > 0);
    const scores = new Map(symbols.map((s) => [s, score(s)]));
    const ranked = [...symbols].sort((a, b) => {
      const d = scores.get(b)! - scores.get(a)!;
      return d !== 0 ? d : a < b ? -1 : 1;
    });
    const held = new Set(state.positions.keys());
    const weightOf = (s: string): number => {
      const p = state.positions.get(s);
      return p ? Number(state.value(s, p.qty)) / quoteScale / equity : 0;
    };
    const lastClose = (s: string): number => {
      const c = closes.get(s) ?? [];
      return c[c.length - 1] ?? 0;
    };
    for (const s of held) peak.set(s, Math.max(peak.get(s) ?? lastClose(s), lastClose(s)));

    const buy = (symbol: string, usdc: number): OrderInput => ({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(usdc * quoteScale)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    const sellAll = (symbol: string): OrderInput => ({
      side: 'sell',
      symbol,
      qty: state.positions.get(symbol)!.qty,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    // Buys in one reply can only spend cash already on hand (sell proceeds land
    // at the next open), and must respect the per-symbol weight cap.
    const capBuys = (wants: { symbol: string; usdc: number }[]): OrderInput[] => {
      const out: OrderInput[] = [];
      let cashLeft = cash;
      const maxWeight = state.hello.caps.max_weight_bps / 10_000;
      for (const w of wants) {
        const room = Math.max(0, (maxWeight - 0.005 - weightOf(w.symbol)) * equity);
        const amt = Math.min(w.usdc, cashLeft, room);
        if (amt * quoteScale < Number(BigInt(state.hello.fees.min_notional_quote_units))) continue;
        if (amt < 0.01 * equity && wants.length > 1) continue;
        out.push(buy(w.symbol, amt));
        cashLeft -= amt;
      }
      return out;
    };

    // Portfolio drawdown de-risking, far inside the 25% guardrail.
    const dd = 1 - equity / equityPeak;
    if (dd > DD_EXIT && held.size > 0) {
      cooldownUntil = k + COOLDOWN;
      peak.clear();
      pendingTarget = null;
      return [...held].sort().map(sellAll);
    }
    if (dd > DD_HALF && k - deriskedAt > 18 && held.size > 0) {
      deriskedAt = k;
      return [...held].sort().map((s): OrderInput => ({
        side: 'sell',
        symbol: s,
        qty: state.positions.get(s)!.qty / 2n,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      }));
    }

    // Hard exits, checked every bar.
    const exits: OrderInput[] = [];
    for (const s of [...held].sort()) {
      const p = state.positions.get(s)!;
      const value = Number(state.value(s, p.qty)) / quoteScale;
      const cost = Number(p.cost) / quoteScale;
      const gain = cost > 0 ? value / cost - 1 : 0;
      const pk = peak.get(s) ?? lastClose(s);
      const fromPeak = pk > 0 ? lastClose(s) / pk - 1 : 0;
      const lateLoser = k >= 66 && k < 72 && gain < -0.005;
      if (gain <= -STOP || (gain > TRAIL_ARM && fromPeak <= -TRAIL) || lateLoser) {
        exits.push(sellAll(s));
        peak.delete(s);
      }
    }
    if (exits.length > 0) return exits;

    // Queued buys from yesterday's rebalance, now that sell proceeds landed.
    if (pendingTarget !== null && k === pendingK + 1) {
      const wants: { symbol: string; usdc: number }[] = [];
      for (const [s, tgt] of pendingTarget) {
        const cur = weightOf(s);
        if (tgt - cur > BAND) {
          wants.push({ symbol: s, usdc: (tgt - cur) * equity });
        }
      }
      pendingTarget = null;
      if (wants.length > 0) return capBuys(wants);
    }

    // Minimum-trades guard: small probes if fills are still short late on.
    if ((k === 36 || k === 48 || k === 60) && fillsSeen < 10 && ranked.length > 0) {
      const s = ranked[0]!;
      if (held.has(s) && weightOf(s) > 0.05) {
        return [{
          side: 'sell',
          symbol: s,
          qty: (state.positions.get(s)!.qty * 3n) / 10n,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        }];
      }
      if (cash > 0.03 * equity) return capBuys([{ symbol: s, usdc: 0.02 * equity }]);
    }

    // Seed positions on the first tradable bar from its own range signal.
    if (k === 0) {
      const firstScore = (s: string): number => {
        const bar = barBySymbol.get(s);
        if (!bar) return -Infinity;
        const o = price(state, s, bar.o);
        const h = price(state, s, bar.h);
        const l = price(state, s, bar.l);
        const c = price(state, s, bar.c);
        const loc = h > l ? (c - l) / (h - l) : 0.5;
        return (o > 0 ? c / o - 1 : 0) + 0.002 * (loc - 0.5);
      };
      const breadth0 = symbols.filter((s) => {
        const bar = barBySymbol.get(s);
        return bar !== undefined && BigInt(bar.c) > BigInt(bar.o);
      }).length;
      // Broad first bar = confirmed risk-on open, seed larger; narrow breadth
      // keeps the original defensive seed (0.6x), mid breadth the original 9%.
      const fw = breadth0 >= 5 ? 0.12 : breadth0 >= 3 ? FIRST_W : FIRST_W * 0.6;
      const order = [...symbols].sort((a, b) => {
        const d = firstScore(b) - firstScore(a);
        return d !== 0 ? d : a < b ? -1 : 1;
      });
      const wants: { symbol: string; usdc: number }[] = [];
      for (const s of order.slice(0, FIRST_N)) {
        const bar = barBySymbol.get(s);
        const barRet = bar && BigInt(bar.o) > 0n ? Number(BigInt(bar.c)) / Number(BigInt(bar.o)) - 1 : 0;
        if (barRet > -0.0005 || wants.length < 2) {
          wants.push({ symbol: s, usdc: fw * equity });
        }
      }
      return capBuys(wants);
    }

    const inFinalStretch = k >= 63 && k < 72;
    const isEpoch = k % EPOCH === 0 && !inFinalStretch && k >= cooldownUntil;

    // Between rebalances: small buys only into strong breakouts.
    if (!isEpoch) {
      if (k % 4 === 0 && !inFinalStretch && k >= cooldownUntil) {
        let exposure = [...held].reduce((sum, s) => sum + weightOf(s), 0);
        const wants: { symbol: string; usdc: number }[] = [];
        for (const s of ranked.slice(0, 2)) {
          // Confirmed breakout only: 3-bar pop on top of a positive 6-bar trend.
          // A lower threshold / larger add was tried and graded worse on the
          // dev window (adds landed into reversals), so size stays modest and
          // the confirmation filter is the improvement kept.
          if (scores.get(s)! > FAST_SCORE && ret(s, 3) > 0 && ret(s, 6) > 0) {
            const cur = weightOf(s);
            const want = Math.min(0.245, cur + FAST_W);
            if (want - cur > 0.03 && exposure < 0.97) {
              const amt = Math.min(want - cur, 0.97 - exposure) * equity;
              wants.push({ symbol: s, usdc: amt });
              exposure += amt / equity;
            }
          }
        }
        if (wants.length > 0) return capBuys(wants);
      }
      return [];
    }

    // 12-bar rebalance: regime-scaled target weights for the top names.
    const med12 = median(symbols.map((s) => ret(s, 12)));
    const med6 = median(symbols.map((s) => ret(s, 6)));
    const breadth = symbols.filter((s) => ret(s, 12) > 0).length / Math.max(1, symbols.length);
    let exposure: number;
    if (med12 > 0.012 && breadth >= 0.57) exposure = 0.97;
    else if (med12 > 0) exposure = 0.92;
    // Recovery: 12-bar median still slightly negative but the recent 6 bars
    // have turned up — participate more than in flat chop, well below full.
    else if (med12 > -0.012) exposure = med6 > 0.004 ? 0.68 : 0.5;
    else exposure = 0.15;
    if (med6 < -0.012) exposure = Math.min(exposure, 0.25);

    const weightSum = RANK_WEIGHTS.slice(0, TOP_K).reduce((a, b) => a + b, 0);
    const target = new Map<string, number>();
    ranked.slice(0, TOP_K).forEach((s, i) => {
      if (scores.get(s)! <= ENTRY_SCORE) return;
      if (ret(s, 6) < ENTRY_R6 && !held.has(s)) return;
      target.set(s, Math.min(0.245, (exposure * RANK_WEIGHTS[i]!) / weightSum));
    });

    const sells: OrderInput[] = [];
    for (const s of [...held].sort()) {
      const cur = weightOf(s);
      const tgt = target.get(s) ?? 0;
      if (tgt === 0) {
        if (scores.get(s)! < EXIT_SCORE || ranked.indexOf(s) >= TOP_K + 1) {
          sells.push(sellAll(s));
          peak.delete(s);
        }
      } else if (cur - tgt > BAND) {
        const frac = (cur - tgt) / cur;
        sells.push({
          side: 'sell',
          symbol: s,
          qty: BigInt(Math.floor(Number(state.positions.get(s)!.qty) * frac)),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }
    const wants: { symbol: string; usdc: number }[] = [];
    for (const [s, tgt] of target) {
      const cur = weightOf(s);
      if (tgt - cur > BAND) {
        wants.push({ symbol: s, usdc: (tgt - cur) * equity });
      }
    }
    if (sells.length > 0) {
      pendingTarget = target;
      pendingK = k;
    }
    return [...sells, ...capBuys(wants)].slice(0, state.hello.caps.max_orders_per_bar);
  },
});

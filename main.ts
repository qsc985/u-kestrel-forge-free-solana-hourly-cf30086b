// Kestrel Forge Solana Hourly Sprint II — regime-switching rotation for a 72-bar,
// long-only window (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; no warm-up).
//
// The bar to beat is equal-weight buy-and-hold, so cash is only a defensive tool, never
// the default. Which signal leads depends on the tape, measured from the universe itself:
//
//   * Broad strength (median 12-bar return up, most names above their EMA): follow
//     volatility-scaled momentum — 4/12/24-bar returns divided by realised vol, so a
//     steady climber outranks a memecoin that merely jumped loudly. Near-full exposure.
//   * Sideways tape: blend momentum with mean reversion (distance below the EMA in vol
//     units), buying orderly dips in names whose longer trend is intact. ~3/4 exposure.
//   * Broad weakness: exposure drops to roughly a third and the ranking flips to
//     relative strength plus low volatility — hold the names falling least, in the
//     smallest size, and let buy-and-hold eat the drawdown. Beating it in a fall is
//     mostly about not being there.
//
// Sizing is inverse-volatility within the picked names (capped at 24% each, under the
// 25% weight cap), rebalanced every 8 bars behind a dead-band so the 10 bps fee plus
// 5 bps slippage per side is not paid to chase noise. A first-bar seed basket (~42%
// invested, equal weight) keeps pace with buy-and-hold while evidence accumulates and
// covers most of the 8-trade guardrail; a pacing rule forces small trades late if the
// fill count is somehow still short. Stops (-6.5% from cost, trailing 8% off the peak
// once up 4%) with an 8-bar cooldown, a portfolio drawdown guard that scales exposure
// down well before the 25% guardrail, and a pool-impact check on buys complete it.
//
// Fully deterministic: no clock, no randomness, no environment, no network — the two
// grading runs produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SEED_FRACTION = 0.42; // equal-weight starter basket on the first tradable bar
const TOP_N = 5; // names held at once
const MAX_WEIGHT = 0.24; // per-name target cap, under caps.max_weight_bps (2500)
const DEAD_BAND = 0.065; // trade only when |current - target| weight exceeds this
const REBALANCE_EVERY = 8; // rotation cadence in bars (stops act on any bar)
const STOP_LOSS = -0.065; // exit a position down this much from cost
const TRAIL_ARM = 0.04; // trailing exit arms once up this much at the peak
const TRAIL_DROP = 0.08; // ...and fires on this fall from the peak close
const COOLDOWN_BARS = 8; // bars a stopped name sits out
const MIN_TRADES = 8; // guardrail
const BUY_SLIPPAGE_BPS = 350; // refuse to chase a gap up; re-evaluate next bar
const SELL_SLIPPAGE_BPS = 900; // exits should fill
const MAX_IMPACT_BPS = 50n; // skip buys into pools too thin for the size

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let seeded = false;
let nextRebalance = 4; // let the seed ride a few hours before the first rotation
let buyBar = -1; // bar after a rotation's sells, when proceeds can fund buys
let filledTrades = 0;
let peakEquity = 0;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function trailingReturn(values: number[], lookback: number): number | null {
  const n = values.length;
  if (n < 2) return null;
  const back = Math.min(lookback, n - 1);
  const then = values[n - 1 - back]!;
  return then > 0 ? values[n - 1]! / then - 1 : null;
}

/** Std-dev of hourly returns over the last `lookback` bars, floored for stability. */
function realisedVol(values: number[], lookback: number): number {
  const n = values.length;
  const rets: number[] = [];
  for (let i = Math.max(1, n - lookback); i < n; i++) {
    if (values[i - 1]! > 0) rets.push(values[i]! / values[i - 1]! - 1);
  }
  if (rets.length < 2) return 0.012;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0025);
}

interface Scored {
  symbol: string;
  momentum: number; // vol-scaled multi-horizon return
  dip: number; // distance below EMA in vol units (positive = oversold vs trend)
  trend: number; // close vs EMA, raw
  vol: number;
  ret12: number;
  score: number;
}

function analyse(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const values = closes.get(symbol) ?? [];
    if (values.length < 3 || state.close(symbol) === null) continue;
    const vol = realisedVol(values, 24);
    let momentum = 0;
    let weightSum = 0;
    for (const [lookback, weight] of [[4, 0.3], [12, 0.45], [24, 0.25]] as const) {
      const ret = trailingReturn(values, lookback);
      if (ret === null) continue;
      const bars = Math.min(lookback, values.length - 1);
      momentum += weight * (ret / (vol * Math.sqrt(bars) + 0.004));
      weightSum += weight;
    }
    if (weightSum === 0) continue;
    momentum /= weightSum;
    const trend = values[values.length - 1]! / ema(values, Math.min(16, values.length)) - 1;
    out.push({
      symbol,
      momentum,
      dip: -trend / (vol * 2 + 0.004),
      trend,
      vol,
      ret12: trailingReturn(values, 12) ?? 0,
      score: 0,
    });
  }
  return out;
}

/** Regime from the universe: median 12-bar return and EMA breadth. */
function regime(scored: Scored[]): { kind: 'up' | 'flat' | 'down'; exposure: number } {
  if (scored.length === 0) return { kind: 'flat', exposure: SEED_FRACTION };
  const rets = scored.map((s) => s.ret12).sort((a, b) => a - b);
  const median = rets[Math.floor(rets.length / 2)]!;
  const breadth = scored.filter((s) => s.trend > 0).length / scored.length;
  if (median > 0.012 && breadth >= 0.57) return { kind: 'up', exposure: 0.96 };
  if (median > 0.002) return { kind: 'up', exposure: 0.88 };
  if (median > -0.012) return { kind: 'flat', exposure: 0.74 };
  if (median > -0.035) return { kind: 'down', exposure: 0.46 };
  return { kind: 'down', exposure: 0.3 };
}

function rank(state: BarsState, scored: Scored[], kind: 'up' | 'flat' | 'down'): Scored[] {
  for (const s of scored) {
    if (kind === 'up') {
      // Follow strength, but a name stretched far above trend is a worse entry.
      s.score = s.momentum + 1.6 * s.trend - 0.25 * Math.max(0, -s.dip - 1.2);
    } else if (kind === 'flat') {
      // Orderly dips in intact trends, with some momentum confirmation.
      s.score = 0.45 * s.momentum + 0.55 * Math.min(s.dip, 1.6) + 1.2 * s.trend;
    } else {
      // Falling tape: least-bad relative strength, penalise volatility hard.
      s.score = 0.8 * s.momentum - 14 * s.vol + 1.0 * s.trend;
    }
    if (state.positions.has(s.symbol)) s.score += 0.16; // hysteresis vs fee churn
  }
  return [...scored].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
}

/** Target weight per symbol: inverse-vol sizing among the picks, capped, regime-scaled. */
function targetWeights(state: BarsState, ranked: Scored[], exposure: number): Map<string, number> {
  const targets = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) targets.set(symbol, 0);
  const eligible = ranked.filter((s) => (cooldownUntil.get(s.symbol) ?? -1) <= state.seq);
  const picked = (eligible.length > 0 ? eligible : ranked.slice(0, 2)).slice(0, TOP_N);
  if (picked.length === 0) return targets;

  // Drawdown guard: scale down well before the 25% guardrail can bind.
  let scaled = exposure;
  if (peakEquity > 0) {
    const drawdown = Number(state.equity) / peakEquity - 1;
    if (drawdown < -0.14) scaled *= 0.3;
    else if (drawdown < -0.09) scaled *= 0.55;
    else if (drawdown < -0.055) scaled *= 0.78;
  }

  // Volatility-spike guard: when the picked names are all moving violently hour to
  // hour, the same exposure risks a much larger drawdown, so trim it before sizing.
  const medianVol = [...picked.map((s) => s.vol)].sort((a, b) => a - b)[Math.floor(picked.length / 2)]!;
  if (medianVol > 0.035) scaled *= 0.55;
  else if (medianVol > 0.025) scaled *= 0.75;

  const floor = Math.min(...picked.map((s) => s.score));
  const raw = picked.map((s) => (0.35 + (s.score - floor)) / (s.vol * 100 + 0.6));
  // Water-filling allocation: cap each name at MAX_WEIGHT and redistribute what the
  // cap frees to the uncapped names, so the targets still sum to the intended
  // exposure instead of silently overshooting it when several names hit the cap.
  const weights = new Array<number>(picked.length).fill(0);
  let remaining = scaled;
  let open = picked.map((_, i) => i);
  while (open.length > 0 && remaining > 1e-9) {
    const rawSum = open.reduce((a, i) => a + raw[i]!, 0);
    const capped = open.filter((i) => (remaining * raw[i]!) / rawSum > MAX_WEIGHT);
    if (capped.length === 0) {
      for (const i of open) weights[i] = (remaining * raw[i]!) / rawSum;
      break;
    }
    for (const i of capped) {
      weights[i] = MAX_WEIGHT;
      remaining -= MAX_WEIGHT;
    }
    open = open.filter((i) => !capped.includes(i));
  }
  picked.forEach((s, i) => targets.set(s.symbol, weights[i]!));
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      const values = closes.get(symbol) ?? [];
      if (close !== null) values.push(Number(close));
      closes.set(symbol, values);
      if (state.positions.has(symbol) && close !== null) {
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? 0, Number(close)));
      } else if (!state.positions.has(symbol)) {
        peakClose.delete(symbol);
      }
    }
    peakEquity = Math.max(peakEquity, Number(state.equity));
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    if (!seeded) {
      seeded = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length > 0) {
        const slice = Math.floor((equity * SEED_FRACTION) / priced.length);
        for (const symbol of priced) {
          if (slice >= minNotional) {
            orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(slice), max_slippage_bps: BUY_SLIPPAGE_BPS });
          }
        }
        if (orders.length > 0) return orders;
      }
    }

    const scored = analyse(state);
    if (scored.length === 0) return [];
    const { kind, exposure } = regime(scored);
    const ranked = rank(state, scored, kind);
    const targets = targetWeights(state, ranked, exposure);

    // Protective exits override targets, on any bar.
    const forcedExit = new Set<string>();
    for (const [symbol, position] of state.positions) {
      const value = Number(state.value(symbol, position.qty));
      const cost = Number(position.cost);
      if (cost <= 0 || value < minNotional) continue;
      const pnl = value / cost - 1;
      const closeNow = closes.get(symbol)?.at(-1);
      const peak = peakClose.get(symbol);
      const entryClose = closeNow !== undefined && pnl > -1 ? closeNow / (1 + pnl) : undefined;
      const trailingHit =
        peak !== undefined && closeNow !== undefined && entryClose !== undefined && entryClose > 0 &&
        peak / entryClose - 1 >= TRAIL_ARM && closeNow / peak - 1 < -TRAIL_DROP;
      if (pnl < STOP_LOSS || trailingHit) {
        forcedExit.add(symbol);
        targets.set(symbol, 0);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      }
    }

    const rotating = state.seq >= nextRebalance;
    const buying = rotating || state.seq === buyBar;

    // Sells first: exits and trims past the dead-band (rotation bars; stops any bar).
    for (const [symbol, position] of state.positions) {
      if (!rotating && !forcedExit.has(symbol)) continue;
      const value = Number(state.value(symbol, position.qty));
      const weight = value / equity;
      const target = targets.get(symbol) ?? 0;
      if (forcedExit.has(symbol) || target === 0) {
        if (value >= minNotional) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      } else if (weight - target > DEAD_BAND) {
        const excess = (weight - target) * equity;
        const fraction = Math.min(1, excess / Math.max(value, 1));
        const qty = (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
        if (qty > 0n && excess >= minNotional) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }

    // Buys with cash already on hand; sell proceeds fund the next bar's top-up.
    let cashAvailable = Number(state.cash);
    const buyCandidates = !buying ? [] : [...targets.entries()]
      .filter(([symbol, target]) => target > 0 && !forcedExit.has(symbol))
      .map(([symbol, target]) => {
        const held = state.positions.get(symbol);
        const value = held ? Number(state.value(symbol, held.qty)) : 0;
        return { symbol, deficit: target * equity - value };
      })
      .filter((c) => c.deficit > DEAD_BAND * equity)
      .sort((a, b) => b.deficit - a.deficit);
    for (const candidate of buyCandidates) {
      if (cashAvailable < minNotional) break;
      const room = Number(state.weightRoom(candidate.symbol));
      const spend = Math.floor(Math.min(candidate.deficit, cashAvailable, room));
      if (spend < minNotional) continue;
      const impact = state.impactBps(candidate.symbol, BigInt(spend));
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      orders.push({ side: 'buy', symbol: candidate.symbol, notional_quote_units: BigInt(spend), max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashAvailable -= spend;
    }

    if (rotating) {
      nextRebalance = state.seq + REBALANCE_EVERY;
      if (orders.some((o) => o.side === 'sell')) buyBar = state.seq + 1;
    } else if (forcedExit.size > 0) {
      buyBar = state.seq + 1;
    }

    // Pacing: never finish under the 8-trade guardrail for lack of signal.
    const tradesShort = MIN_TRADES + 2 - filledTrades;
    if (orders.length === 0 && tradesShort > 0 && state.seq >= 72 - tradesShort * 3) {
      const held = [...state.positions.entries()]
        .map(([symbol, p]) => ({ symbol, qty: p.qty, value: Number(state.value(symbol, p.qty)) }))
        .sort((a, b) => a.value - b.value);
      const bestNotHeld = ranked.find((s) => !state.positions.has(s.symbol));
      if (held.length > 0 && (bestNotHeld === undefined || state.seq % 2 === 0)) {
        orders.push({ side: 'sell', symbol: held[0]!.symbol, qty: held[0]!.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      } else if (bestNotHeld !== undefined && cashAvailable >= minNotional) {
        const spend = Math.floor(Math.min(equity * 0.03, cashAvailable));
        if (spend >= minNotional) {
          orders.push({ side: 'buy', symbol: bestNotHeld.symbol, notional_quote_units: BigInt(spend), max_slippage_bps: BUY_SLIPPAGE_BPS });
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

// Minimal bars-replay/v1 shim (Node 22, erasable TypeScript, node:readline only).
// Speaks one JSON line per batch on stdin/stdout and keeps account state current.
import { createInterface } from 'node:readline';

export interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
export interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: 'USDC'; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: false; leverage: false };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
export interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
export interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null; decided_bar: number; fill_bar: number; price: string; qty: string; notional_quote_units: string; fee_quote_units: string }
export interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[]; equity_quote_units: string } }
export interface Done { type: 'done'; seq: number; reason: string; account: Batch['account'] }
export type OrderInput =
  | { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number; client_id?: string }
  | { side: 'sell'; symbol: string; qty: bigint; max_slippage_bps: number; client_id?: string };

export class BarsState {
  readonly hello: Hello;
  seq = -1;
  t = -1;
  cash: bigint;
  equity: bigint;
  readonly positions = new Map<string, { qty: bigint; cost: bigint }>();
  readonly latest = new Map<string, Bar>();
  readonly symbols = new Map<string, HelloSymbol>();
  readonly warmupBars: number;
  constructor(hello: Hello) {
    this.hello = hello;
    this.warmupBars = hello.warmup_bars ?? 0;
    this.cash = this.equity = BigInt(hello.capital.quote_units);
    for (const s of hello.symbols) this.symbols.set(s.symbol, s);
  }
  get warmingUp(): boolean { return this.warmupBars > 0 && this.seq < this.warmupBars; }
  close(symbol: string): bigint | null {
    const b = this.latest.get(symbol);
    return b === undefined ? null : BigInt(b.c);
  }
  value(symbol: string, qty: bigint): bigint {
    const s = this.symbols.get(symbol);
    const price = this.close(symbol);
    if (s === undefined || price === null) return 0n;
    return (qty * price * 10n ** BigInt(this.hello.capital.quote_scale)) / 10n ** BigInt(s.qty_scale + s.price_scale);
  }
  depthAt(symbol: string): bigint[] | null {
    const b = this.latest.get(symbol);
    return b === undefined ? null : b.c_depth.map((d) => BigInt(d));
  }
  impactBps(symbol: string, amount: bigint): bigint | null {
    const depth = this.depthAt(symbol);
    if (depth === null || depth.length === 0 || depth.some((d) => d <= 0n)) return null;
    const prod = depth.reduce((p, d) => p * d, 1n);
    const sum = depth.reduce((acc, _d, i) => acc + depth.reduce((p, d, j) => (j === i ? p : p * d), 1n), 0n);
    return (amount * 1_000_000n * 10_000n * sum) / (10n ** BigInt(this.hello.capital.quote_scale) * prod);
  }
  weightRoom(symbol: string): bigint {
    const room = (BigInt(this.hello.caps.max_weight_bps) * this.equity) / 10_000n
      - this.value(symbol, this.positions.get(symbol)?.qty ?? 0n);
    return room > 0n ? room : 0n;
  }
  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.t = batch.t;
    for (const b of batch.bars) this.latest.set(b.symbol, b);
    this.cash = BigInt(batch.account.cash_quote_units);
    this.equity = BigInt(batch.account.equity_quote_units);
    this.positions.clear();
    for (const p of batch.account.positions) {
      this.positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
    }
  }
}

export interface Bot {
  onBatch(state: BarsState, batch: Batch): OrderInput[] | void;
}

export async function runBars(bot: Bot): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let state: BarsState | null = null;
  let nextId = 1;
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      state = new BarsState(msg as unknown as Hello);
    } else if (msg.type === 'batch') {
      if (state === null) throw new Error('batch before hello');
      const batch = msg as unknown as Batch;
      state.applyBatch(batch);
      const inputs = bot.onBatch(state, batch) ?? [];
      const orders = inputs.slice(0, state.hello.caps.max_orders_per_bar).map((o) =>
        o.side === 'buy'
          ? { side: o.side, client_id: o.client_id ?? `o${nextId++}`, symbol: o.symbol, notional_quote_units: o.notional_quote_units.toString(), max_slippage_bps: o.max_slippage_bps }
          : { side: o.side, client_id: o.client_id ?? `o${nextId++}`, symbol: o.symbol, qty: o.qty.toString(), max_slippage_bps: o.max_slippage_bps });
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      lines.close();
      process.stdin.destroy();
      return;
    } else {
      throw new Error(`unknown message type ${msg.type}`);
    }
  }
  throw new Error('input ended before done');
}

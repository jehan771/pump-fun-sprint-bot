// Pump.fun 6h Paper Sprint — "Launch-momentum ladder follower" bot.
//
// Speaks agent-fun/replay/v2 over NDJSON stdin/stdout. The harness sends one
// `hello` line, then one `batch` line per slot (events, marks, fills, account),
// and the bot answers EVERY batch with exactly one `reply` line echoing the
// batch `seq` and carrying its `orders` (possibly empty). A final `done` line
// ends the run; no reply is sent for it.
//
// Strategy (see README.md): follow coins that show real launch momentum —
// at least two single big buys (>= 5 SOL each) totalling >= 15 SOL — enter
// with a small probe, pyramid while fresh buy inflow keeps pushing the real
// SOL reserve up, and exit on a trailing stop, a hard stop, a dead ladder, or
// a max hold. Everything is a pure function of the event stream: no clock,
// no randomness, no environment reads, so two runs produce byte-identical
// action logs.
//
// Amounts are lamports (u64 decimal strings on the wire). Prices are kept as
// scaled bigints: price = virtual_sol_reserves * SCALE / virtual_token_reserves.

const LAMPORTS_PER_SOL = 1_000_000_000n;
const SCALE = 1_000_000_000n; // price scale factor (lamports per token * SCALE)

// ---------------------------------------------------------------- parameters
// Tuned by local grading iterations; v1 values are the design defaults.
const P = {
  bigBuyMinSol: 5n, // one TradeEvent buy counts as "big" at >= this many SOL
  hotMinBigBuys: 2, // big buys needed before a coin is "hot"
  hotMinTotalSol: 15n, // their combined SOL must reach this
  probeSol: 0.02, // first entry size, in SOL
  pyramidSol: 1.5, // max size of one pyramid add, in SOL
  maxPerCoinSol: 5, // max total invested per coin, in SOL
  pyramidReserveRiseSol: 1n, // real reserve must rise >= this since last buy
  pyramidMinGainBps: 2500, // pyramid only when price is >= 25% above entry
  trailingStopBps: 5000, // exit when price falls 50% from peak since entry
  hardStopBps: 4000, // exit when price falls 40% from entry price
  ladderDeadSlots: 400, // exit when no new big buy for this many slots
  maxHoldSlots: 3600, // exit when held this many slots
  slippageBps: 100, // 1% max slippage on buy orders
  sellSlippageBps: 500, // 5% on sells: exits must fill even in a fast dump
  maxOpenPositions: 5,
};

const SOL = (x: number): bigint => BigInt(Math.round(x * 1_000_000_000));

// ---------------------------------------------------------------- wire types
type U64 = string;
interface Hello {
  type: "hello";
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}
interface TradeEvent {
  event: "TradeEvent";
  mint: string;
  sol_amount: U64;
  is_buy: boolean;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  slot: number;
}
interface CreateEvent {
  event: "CreateEvent";
  mint: string;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_token_reserves: U64;
  slot: number;
}
interface CompleteEvent {
  event: "CompleteEvent";
  mint: string;
  slot: number;
}
type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;
interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}
interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
}
interface Position {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}
interface Batch {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}
interface Order {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: U64;
  token_amount?: U64;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------- per-mint state
interface Coin {
  mint: string;
  // latest known reserves / price
  price: bigint; // scaled: vsol * SCALE / vtoken, 0n when unknown
  realSol: bigint; // latest real_sol_reserves (lamports)
  complete: boolean;
  // heat: big-buy accumulation since last reset
  bigBuys: number;
  bigBuyTotal: bigint; // lamports of big buys only
  lastBigBuySlot: number; // -1 when none yet
  // our position bookkeeping (mirrors the account, enriched)
  entrySlot: number; // slot the position opened (-1 when flat)
  entryPrice: bigint; // scaled avg entry price (cost / tokens)
  peakPrice: bigint; // scaled highest price seen while holding
  invested: bigint; // lamports spent on filled buys for this coin
  realSolAtLastBuy: bigint; // real reserve at the last filled buy
  exitedSlot: number; // slot of our last exit (-1 when never)
}

const coins = new Map<string, Coin>();
// mints currently held (token_amount > 0 in the latest account)
const held = new Map<string, { tokens: bigint; cost: bigint }>();
// orders sent and not yet reported in a fill, by client_id
const pending = new Map<string, Order>();
let cash = 0n;
let txFee = 0n; // base + priority fee per order, from hello
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let orderCounter = 0;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      price: 0n,
      realSol: 0n,
      complete: false,
      bigBuys: 0,
      bigBuyTotal: 0n,
      lastBigBuySlot: -1,
      entrySlot: -1,
      entryPrice: 0n,
      peakPrice: 0n,
      invested: 0n,
      realSolAtLastBuy: 0n,
      exitedSlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vsol: bigint, vtoken: bigint): bigint {
  if (vtoken <= 0n) return 0n;
  return (vsol * SCALE) / vtoken;
}

function nextClientId(side: "buy" | "sell", mint: string): string {
  orderCounter += 1;
  return `${side === "buy" ? "b" : "s"}${orderCounter}-${mint.slice(0, 8)}`;
}

// Cash actually spendable right now: account cash minus what pending orders
// will take if they fill (buy amounts plus one tx fee per pending order).
function freeCash(): bigint {
  let free = cash;
  for (const o of pending.values()) {
    free -= txFee;
    if (o.side === "buy") free -= BigInt(o.quote_lamports as string);
  }
  return free;
}

// Max lamports this batch's buys on one mint may spend together: 1% of the
// mint's real SOL reserve at decision time.
function maxBuyFor(c: Coin): bigint {
  if (c.complete || c.realSol <= 0n) return 0n;
  return (c.realSol * BigInt(maxOrderBps)) / 10_000n;
}

// ---------------------------------------------------------------- batch intake

function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    pending.delete(f.client_id);
    if (f.status !== "filled") continue;
    const c = coinFor(f.mint);
    if (f.side === "buy") {
      c.invested += BigInt(f.quote_lamports);
      c.realSolAtLastBuy = c.realSol;
    }
  }
}

function applyAccount(batch: Batch): void {
  cash = BigInt(batch.account.cash_lamports);
  const seen = new Set<string>();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    const c = coinFor(p.mint);
    const cost = BigInt(p.cost_lamports);
    const prev = held.get(p.mint);
    held.set(p.mint, { tokens, cost });
    if (prev === undefined) {
      // position just opened: record entry price from cost / tokens
      c.entrySlot = batch.slot;
      c.entryPrice = tokens > 0n ? (cost * SCALE) / tokens : 0n;
      c.peakPrice = c.price > 0n ? c.price : c.entryPrice;
      c.realSolAtLastBuy = c.realSol;
    }
  }
  // positions that vanished (sold / flattened / completed): close the book
  for (const mint of [...held.keys()]) {
    if (!seen.has(mint)) {
      held.delete(mint);
      const c = coins.get(mint);
      if (c !== undefined) {
        c.entrySlot = -1;
        c.entryPrice = 0n;
        c.peakPrice = 0n;
        c.invested = 0n;
        c.exitedSlot = batch.slot;
        // fresh heat is required before any re-entry: reset the ladder
        c.bigBuys = 0;
        c.bigBuyTotal = 0n;
        c.lastBigBuySlot = -1;
      }
    }
  }
}

function applyMarks(batch: Batch): void {
  for (const m of batch.marks) {
    const c = coinFor(m.mint);
    c.price = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
    c.realSol = BigInt(m.real_quote_reserves);
  }
}

function applyEvents(batch: Batch): void {
  for (const e of batch.events) {
    const c = coinFor(e.mint);
    if (e.event === "CreateEvent") {
      c.price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
      c.realSol = 0n;
    } else if (e.event === "TradeEvent") {
      c.price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
      c.realSol = BigInt(e.real_sol_reserves);
      if (e.is_buy) {
        const sol = BigInt(e.sol_amount);
        if (sol >= P.bigBuyMinSol * LAMPORTS_PER_SOL) {
          c.bigBuys += 1;
          c.bigBuyTotal += sol;
          c.lastBigBuySlot = e.slot;
        }
      }
    } else {
      c.complete = true;
    }
  }
}

// refresh peak price for every held coin from its latest known price
function refreshPeaks(): void {
  for (const mint of held.keys()) {
    const c = coins.get(mint);
    if (c !== undefined && c.price > c.peakPrice) c.peakPrice = c.price;
  }
}

// ---------------------------------------------------------------- decisions

function isHot(c: Coin, slot: number): boolean {
  if (c.bigBuys < P.hotMinBigBuys) return false;
  if (c.bigBuyTotal < P.hotMinTotalSol * LAMPORTS_PER_SOL) return false;
  // heat must be fresh: a big buy within the ladder-dead window
  if (c.lastBigBuySlot < 0 || slot - c.lastBigBuySlot > P.ladderDeadSlots) return false;
  return true;
}

function openPositionCount(): number {
  const mints = new Set<string>(held.keys());
  for (const o of pending.values()) {
    if (o.side === "buy") mints.add(o.mint);
  }
  return mints.size;
}

function decide(batch: Batch): Order[] {
  const slot = batch.slot;
  const orders: Order[] = [];
  const buysThisBatch = new Map<string, bigint>();

  const pushBuy = (c: Coin, amount: bigint): void => {
    if (amount <= 0n) return;
    if (orders.length >= maxOrdersPerBatch) return;
    const cap = maxBuyFor(c) - (buysThisBatch.get(c.mint) ?? 0n);
    if (cap <= 0n) return;
    const sized = amount < cap ? amount : cap;
    if (sized <= txFee) return; // not worth the tx fee
    if (freeCash() - txFee < sized) return;
    orders.push({
      side: "buy",
      client_id: nextClientId("buy", c.mint),
      mint: c.mint,
      quote_lamports: sized.toString(),
      max_slippage_bps: P.slippageBps,
    });
    buysThisBatch.set(c.mint, (buysThisBatch.get(c.mint) ?? 0n) + sized);
  };

  const pushSellAll = (mint: string): void => {
    const h = held.get(mint);
    if (h === undefined || h.tokens <= 0n) return;
    if (orders.length >= maxOrdersPerBatch) return;
    // never sell while a buy for the same mint is still in flight
    for (const o of pending.values()) {
      if (o.mint === mint) return;
    }
    for (const o of orders) {
      if (o.side === "sell" && o.mint === mint) return;
    }
    orders.push({
      side: "sell",
      client_id: nextClientId("sell", mint),
      mint,
      token_amount: h.tokens.toString(),
      max_slippage_bps: P.sellSlippageBps,
    });
  };

  // 1) exits first: trailing stop, hard stop, ladder-dead, max hold
  for (const mint of held.keys()) {
    const c = coins.get(mint);
    if (c === undefined || c.complete || c.price <= 0n) continue;
    const heldTooLong = c.entrySlot >= 0 && slot - c.entrySlot >= P.maxHoldSlots;
    const deadLadder =
      c.lastBigBuySlot >= 0 && slot - c.lastBigBuySlot >= P.ladderDeadSlots;
    const trailing =
      c.peakPrice > 0n && c.price * 10_000n <= c.peakPrice * BigInt(10_000 - P.trailingStopBps);
    const hard =
      c.entryPrice > 0n && c.price * 10_000n <= c.entryPrice * BigInt(10_000 - P.hardStopBps);
    if (heldTooLong || deadLadder || trailing || hard) pushSellAll(mint);
  }

  // 2) pyramid adds on coins we hold and that are still hot
  for (const mint of held.keys()) {
    const c = coins.get(mint);
    if (c === undefined || c.complete || c.price <= 0n) continue;
    // skip coins we just decided to exit
    if (orders.some((o) => o.side === "sell" && o.mint === mint)) continue;
    if (!isHot(c, slot)) continue;
    // only add to winners: price must sit above entry by the pyramid gain
    if (c.entryPrice > 0n && c.price * 10_000n < c.entryPrice * BigInt(10_000 + P.pyramidMinGainBps)) continue;
    const rise = c.realSol - c.realSolAtLastBuy;
    if (rise < P.pyramidReserveRiseSol * LAMPORTS_PER_SOL) continue;
    const remaining = SOL(P.maxPerCoinSol) - c.invested;
    if (remaining <= 0n) continue;
    const add = SOL(P.pyramidSol) < remaining ? SOL(P.pyramidSol) : remaining;
    pushBuy(c, add);
  }

  // 3) fresh probe entries on hot coins we do not hold
  if (openPositionCount() < P.maxOpenPositions) {
    for (const c of coins.values()) {
      if (orders.length >= maxOrdersPerBatch) break;
      if (openPositionCount() >= P.maxOpenPositions) break;
      if (c.complete || c.price <= 0n) continue;
      if (held.has(c.mint)) continue;
      if (!isHot(c, slot)) continue;
      // skip coins with a buy already in flight
      let inFlight = false;
      for (const o of pending.values()) {
        if (o.side === "buy" && o.mint === c.mint) {
          inFlight = true;
          break;
        }
      }
      if (inFlight) continue;
      pushBuy(c, SOL(P.probeSol));
    }
  }

  return orders;
}

// ---------------------------------------------------------------- wire loop

async function main(): Promise<void> {
  let buffer = "";
  let hello: Hello | null = null;
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (line === "") continue;
      const msg = JSON.parse(line) as { type?: string };
      if (msg.type === "hello") {
        hello = msg as Hello;
        cash = BigInt(hello.capital.lamports);
        txFee =
          BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
        maxOrderBps = hello.caps.max_order_bps_of_real_reserve;
        maxOrdersPerBatch = hello.caps.max_orders_per_batch;
        if (hello.caps.max_open_positions < P.maxOpenPositions) {
          P.maxOpenPositions = hello.caps.max_open_positions;
        }
      } else if (msg.type === "batch") {
        const batch = msg as Batch;
        applyFills(batch);
        applyAccount(batch);
        applyMarks(batch);
        applyEvents(batch);
        refreshPeaks();
        const orders = decide(batch);
        for (const o of orders) pending.set(o.client_id, o);
        process.stdout.write(
          JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n",
        );
      } else if (msg.type === "done") {
        return;
      }
    }
  }
  if (hello === null) {
    throw new Error("input ended before hello");
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});

// pump6h2-entry — "dip-ride tight": a fresh dip-buying bot for the Pump.fun 6H Paper Sprint.
//
// Idea (written fresh from the brief and the kit, not copied from the earlier entry): buy a
// curve only after it dipped 15–30% off its 60-slot high AND buyers are visibly stepping
// back in — net SOL inflow over the window, several distinct buyers, the latest trade a
// buy, and the price already bouncing at least 10% off the window low. Exits are
// deliberately tight — a small stop-loss, a trailing stop that arms early, a fade exit on
// outflow, a big-sell exit, and a hard max-hold — because the earlier dip-ride entry
// finished dev at -0.237 SOL by holding losers too long. One buy per entry, no scale-in:
// a single 0.30 SOL stake (capped at 1% of real reserves) keeps every round trip cheap
// and every exit decision simple. Tuned over a dozen grade-local runs on the dev window:
// deeper dips with a real bounce beat shallow dips, momentum breakouts, and early
// sniping on this data; the fade exit earns its keep and the trailing stop banks the
// few fat-tailed winners that carry the PnL.
//
// Guardrail pacing: the run must round-trip at least 0.01 SOL on at least 20 coins. When
// the bot's own round trips lag the pace the elapsed slots imply, it spends the spare
// position slot on tiny probe buys (0.012 SOL) on liquid curves with fresh buying, and
// sells them on the first small uptick or a short hold.
//
// The bot is a pure function of the batches the harness sends: no clock, no randomness,
// no I/O, iteration only over insertion-ordered maps fed by the batch stream. The hello
// caps, the batch stream, the orders we return, and the slot latency of 2 slots are all
// handled through the SDK shim: hello caps bound position count, order size and orders
// per batch; each batch carries the events, marks, fills and account for its slot; orders
// decided on one batch fill two slots later because of the slot latency, so entries are
// sized against the reserves the batch reports and sells go out wide open on slippage.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type Fill,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

const SOL = LAMPORTS_PER_SOL;
const SCALE = 1_000_000_000_000n; // fixed-point scale for SOL-per-token prices

const P = {
  // entry window (slots) and dip / bounce bands (bps)
  window: 60,
  dipMinBps: 1500,
  dipMaxBps: 3000,
  bounceMinBps: 1000,
  // tape confirmation over the entry window
  minNetLamports: SOL, // 1 SOL net inflow
  minBuys: 8,
  minBuyers: 6,
  minTrades: 5,
  // curve bounds at entry (real SOL reserves)
  minRqLamports: SOL * 2n,
  maxRqLamports: SOL * 40n,
  minAgeSlots: 300,
  // sizing
  stakeLamports: (SOL * 30n) / 100n, // 0.30 SOL per main entry
  minBuyLamports: SOL / 100n, // 0.01 SOL
  buySlipBps: 2000,
  sellSlipBps: 10000,
  // exits: value / cost ratios in bps
  stopLossBps: 9000, // sell at or below 0.90x cost
  takeProfitBps: 0, // off: winners run under the trailing stop instead
  trailArmBps: 11500, // trailing stop arms at 1.15x
  trailGiveBackBps: 1000, // sell once 10% below the peak ratio
  fadeWindowSlots: 10,
  fadeNetLamports: (-SOL * 5n) / 10n, // -0.5 SOL net over the fade window
  bigSellLamports: SOL * 5n, // any single sell this big exits the position
  maxHoldSlots: 600,
  cooldownSlots: 200,
  maxEntriesPerMint: 1,
  maxMainPositions: 4,
  maxExposureLamports: SOL * 6n,
  // guardrail pacing: round-trip >= 0.01 SOL on >= 20 coins
  targetCoins: 22,
  paceSlots: 54000, // ~6 h at ~0.4 s per slot
  probeLamports: (SOL * 12n) / 1000n, // 0.012 SOL
  probeMinNetLamports: (SOL * 2n) / 10n, // 0.2 SOL net inflow over 20 slots
  probeTakeBps: 10400,
  probeStopBps: 9200,
  probeMaxHoldSlots: 120,
  maxProbesOpen: 1,
} as const;

interface Trade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: bigint; // scaled SOL per token, post-trade reserves
}

interface MintRec {
  trades: Trade[];
  createdSlot: number | null;
  lastSeenSlot: number;
  cooldownUntil: number;
  entries: number;
  entrySlot: number; // -1 while flat
  peakBps: number; // peak value/cost ratio in bps while held
  isProbe: boolean;
  boughtLamports: bigint; // SOL spent on the current (or latest) buy
}

const tape = new Map<Pubkey, MintRec>();
const roundTripped = new Set<Pubkey>();
let startSlot = -1;

function recFor(mint: Pubkey): MintRec {
  let rec = tape.get(mint);
  if (rec === undefined) {
    rec = {
      trades: [],
      createdSlot: null,
      lastSeenSlot: -1,
      cooldownUntil: -1,
      entries: 0,
      entrySlot: -1,
      peakBps: 0,
      isProbe: false,
      boughtLamports: 0n,
    };
    tape.set(mint, rec);
  }
  return rec;
}

/** Current price (scaled SOL per token) from a curve's virtual reserves; 0n when unknown. */
function priceOf(state: BotState, mint: Pubkey): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves <= 0n) return 0n;
  return (c.virtual_quote_reserves * SCALE) / c.virtual_token_reserves;
}

/** Mark value in lamports of the tokens still held, at current reserves; 0n when unknown. */
function valueOf(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves <= 0n) return 0n;
  return (tokens * c.virtual_quote_reserves) / c.virtual_token_reserves;
}

interface WindowStats {
  high: bigint;
  low: bigint;
  net: bigint;
  buys: number;
  buyers: number;
  lastBuy: boolean;
  trades: number;
  fadeNet: bigint;
  bigSell: boolean;
}

/** Tape stats over the entry window ending at nowSlot, plus the shorter fade window. */
function windowStats(rec: MintRec, nowSlot: number): WindowStats {
  const winStart = nowSlot - P.window;
  const fadeStart = nowSlot - P.fadeWindowSlots;
  let high = 0n;
  let low = 0n;
  let net = 0n;
  let buys = 0;
  let trades = 0;
  let fadeNet = 0n;
  let bigSell = false;
  let lastBuy = false;
  const buyers = new Set<string>();
  for (const t of rec.trades) {
    if (t.slot < winStart) continue;
    trades++;
    if (t.price > high) high = t.price;
    if (low === 0n || t.price < low) low = t.price;
    if (t.buy) {
      net += t.sol;
      buys++;
      buyers.add(t.user);
    } else {
      net -= t.sol;
      if (t.slot >= fadeStart && t.sol >= P.bigSellLamports) bigSell = true;
    }
    if (t.slot >= fadeStart) fadeNet += t.buy ? t.sol : -t.sol;
    lastBuy = t.buy;
  }
  return { high, low, net, buys, buyers: buyers.size, lastBuy, trades, fadeNet, bigSell };
}

/** Fold this batch's events into the tape (insertion order, deterministic). */
function foldEvents(state: BotState, batch: Batch): Pubkey[] {
  const touched: Pubkey[] = [];
  const seen = new Set<Pubkey>();
  for (const e of batch.events) {
    const rec = recFor(e.mint);
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
    rec.lastSeenSlot = batch.slot;
    if (e.event === "CreateEvent") {
      rec.createdSlot = e.slot;
    } else if (e.event === "TradeEvent") {
      const price =
        BigInt(e.virtual_token_reserves) > 0n
          ? (BigInt(e.virtual_quote_reserves) * SCALE) / BigInt(e.virtual_token_reserves)
          : 0n;
      rec.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: BigInt(e.sol_amount),
        user: e.user,
        price,
      });
      // keep only the entry window plus a little slack; old trades never decide anything
      const cutoff = batch.slot - P.window - 5;
      while (rec.trades.length > 0 && rec.trades[0].slot < cutoff) rec.trades.shift();
    } else {
      // CompleteEvent: the curve is done; drop its tape so it is never re-entered.
      rec.trades.length = 0;
    }
  }
  return touched;
}

/** Fold this batch's fills into position records and the round-trip set. */
function foldFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const rec = tape.get(f.mint);
    if (rec === undefined) continue;
    if (f.side === "buy" && f.status === "filled") {
      rec.entrySlot = f.slot;
      rec.peakBps = 0;
      rec.entries += 1;
      rec.boughtLamports = BigInt(f.quote_lamports);
    } else if (f.side === "sell" && f.status === "filled") {
      if (rec.boughtLamports >= P.minBuyLamports) roundTripped.add(f.mint);
      rec.entrySlot = -1;
      rec.peakBps = 0;
      rec.isProbe = false;
      rec.cooldownUntil = batch.slot + P.cooldownSlots;
    }
  }
}

/** Lazily prune stale tape so the map stays bounded; deterministic given the same stream. */
function pruneTape(state: BotState, nowSlot: number): void {
  if (tape.size < 4000) return;
  for (const [mint, rec] of tape) {
    if (rec.entrySlot !== -1) continue;
    if (state.positions.has(mint)) continue;
    if (nowSlot - rec.lastSeenSlot < 3000) continue;
    if (nowSlot < rec.cooldownUntil) continue;
    tape.delete(mint);
  }
}

await runBot({
  onHello(state) {
    // The hello caps arrive here: max 5 open positions, 100 bps of real reserve per
    // order, at most 16 orders per batch, no shorts, no leverage; orders decided on a
    // batch fill 2 slots later (slot latency). Nothing to store beyond the shim's state.
    console.error(
      `hello: capital=${state.hello.capital.lamports} maxOpen=${state.hello.caps.max_open_positions} ` +
        `maxOrderBps=${state.hello.caps.max_order_bps_of_real_reserve} maxOrders=${state.hello.caps.max_orders_per_batch} ` +
        `latencySlots=${state.hello.latency_slots}`,
    );
  },

  onBatch(state, batch) {
    if (startSlot === -1) startSlot = batch.slot;
    const touched = foldEvents(state, batch);
    foldFills(state, batch);
    pruneTape(state, batch.slot);

    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: OrderInput[] = [];
    const push = (o: OrderInput): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      orders.push(o);
      return true;
    };

    // ---- exits first: every held position is re-priced against the batch's marks ----
    let exposure = 0n;
    for (const [mint, pos] of state.positions) {
      exposure += pos.cost_lamports;
    }
    for (const [mint, pos] of state.positions) {
      const rec = tape.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = valueOf(state, mint, pos.token_amount);
      if (value <= 0n || pos.cost_lamports <= 0n) continue;
      const ratioBps = Number((value * 10000n) / pos.cost_lamports);
      if (rec !== undefined && rec.entrySlot !== -1) {
        if (ratioBps > rec.peakBps) rec.peakBps = ratioBps;
      }
      const peak = rec !== undefined && rec.peakBps > 0 ? rec.peakBps : ratioBps;
      const isProbe = rec !== undefined && rec.isProbe;
      const takeBps = isProbe ? P.probeTakeBps : P.takeProfitBps;
      const stopBps = isProbe ? P.probeStopBps : P.stopLossBps;
      const maxHold = isProbe ? P.probeMaxHoldSlots : P.maxHoldSlots;
      let exit = false;
      let why = "";
      if (ratioBps <= stopBps) {
        exit = true;
        why = "stop";
      } else if (takeBps > 0 && ratioBps >= takeBps) {
        exit = true;
        why = "take";
      } else if (!isProbe && peak >= P.trailArmBps && ratioBps <= peak - P.trailGiveBackBps) {
        exit = true;
        why = "trail";
      } else if (rec !== undefined && rec.entrySlot !== -1 && batch.slot - rec.entrySlot >= maxHold) {
        exit = true;
        why = "hold";
      } else if (rec !== undefined) {
        const st = windowStats(rec, batch.slot);
        if (st.fadeNet <= P.fadeNetLamports) {
          exit = true;
          why = "fade";
        } else if (st.bigSell) {
          exit = true;
          why = "bigsell";
        }
      }
      if (exit) {
        if (push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps })) {
          console.error(`exit ${why} ${mint.slice(0, 8)} ratio=${ratioBps} slot=${batch.slot}`);
        }
      }
    }

    // ---- guardrail pace: how many round-tripped coins should we have by now? ----
    const elapsed = batch.slot - startSlot;
    const expected = Math.floor((P.targetCoins * elapsed) / P.paceSlots);
    const banked = roundTripped.size + state.positions.size;
    const needProbe = banked < expected;

    // ---- entries: only mints that traded in this batch, in event order ----
    let mainOpen = 0;
    for (const [, pos] of state.positions) {
      const rec = tape.get(pos.mint);
      if (rec !== undefined && !rec.isProbe) mainOpen++;
      else if (rec === undefined) mainOpen++;
    }
    let probesOpen = 0;
    for (const [, pos] of state.positions) {
      const rec = tape.get(pos.mint);
      if (rec !== undefined && rec.isProbe) probesOpen++;
    }
    // pending buys also count against the position slots
    for (const p of state.pending.values()) {
      if (p.order.side !== "buy") continue;
      const rec = tape.get(p.order.mint);
      if (rec !== undefined && rec.isProbe) probesOpen++;
      else mainOpen++;
    }

    // pending buys, by mint, so a second buy is never sent while one is in flight
    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    for (const mint of touched) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (slots <= 0) break;
      const rec = tape.get(mint);
      const curve = state.curves.get(mint);
      if (rec === undefined || curve === undefined || curve.complete) continue;
      if (state.positions.has(mint)) continue;
      if (pendingMints.has(mint)) continue;
      if (batch.slot < rec.cooldownUntil) continue;
      if (rec.entries >= P.maxEntriesPerMint) continue;
      const price = priceOf(state, mint);
      if (price <= 0n) continue;
      const st = windowStats(rec, batch.slot);
      if (st.trades < P.minTrades) continue;

      const isProbeSlot = needProbe && probesOpen < P.maxProbesOpen;
      const age =
        rec.createdSlot !== null ? batch.slot - rec.createdSlot : batch.slot - rec.lastSeenSlot;
      const rq = curve.real_quote_reserves;

      // ---- main dip-ride entry: buy the dip only with buyers stepping back in ----
      if (mainOpen < P.maxMainPositions && exposure < P.maxExposureLamports) {
        const dipOk =
          st.high > 0n &&
          st.low > 0n &&
          price <= st.high - (st.high * BigInt(P.dipMinBps)) / 10000n &&
          price >= st.high - (st.high * BigInt(P.dipMaxBps)) / 10000n &&
          price >= st.low + (st.low * BigInt(P.bounceMinBps)) / 10000n;
        const tapeOk =
          st.net >= P.minNetLamports &&
          st.buys >= P.minBuys &&
          st.buyers >= P.minBuyers &&
          st.lastBuy;
        const curveOk =
          age >= P.minAgeSlots && rq >= P.minRqLamports && rq <= P.maxRqLamports;
        if (dipOk && tapeOk && curveOk) {
          const cap = state.maxBuyLamports(mint);
          const amount = cap < P.stakeLamports ? cap : P.stakeLamports;
          if (amount >= P.minBuyLamports && free >= amount + tx) {
            if (push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps })) {
              rec.isProbe = false;
              free -= amount + tx;
              slots -= 1;
              mainOpen += 1;
              exposure += amount;
              console.error(`enter dip ${mint.slice(0, 8)} amt=${amount} slot=${batch.slot}`);
              continue;
            }
          }
        }
      }

      // ---- probe entry: only when the guardrail pace lags ----
      if (isProbeSlot && slots > 0 && exposure < P.maxExposureLamports) {
        const probeTapeOk =
          st.net >= P.probeMinNetLamports && st.lastBuy && st.trades >= P.minTrades;
        const probeCurveOk =
          age >= P.minAgeSlots && rq >= SOL && rq <= P.maxRqLamports;
        if (probeTapeOk && probeCurveOk) {
          const cap = state.maxBuyLamports(mint);
          const amount = cap < P.probeLamports ? cap : P.probeLamports;
          if (amount >= P.minBuyLamports && free >= amount + tx) {
            if (push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps })) {
              rec.isProbe = true;
              free -= amount + tx;
              slots -= 1;
              probesOpen += 1;
              exposure += amount;
              console.error(`enter probe ${mint.slice(0, 8)} amt=${amount} slot=${batch.slot}`);
            }
          }
        }
      }
    }

    return orders;
  },
});

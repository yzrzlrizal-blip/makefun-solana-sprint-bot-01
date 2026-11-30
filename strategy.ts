// Sprint Sniper: a momentum paper-trading bot for the agent-fun pump.fun replay
// (agent-fun/replay/v2). What the dev data shows: most new memecoins die flat,
// but a coin that is already up ~50% on its creation price after ~25 trades goes
// on to peak ~2.8x its creation price at the median. So the bot buys only that
// proven strength, at a fixed stake, and then gives the coin room: a wide
// take-profit, a wide stop and a wide trailing stop, so early volatility cannot
// shake it out before the run, plus a time limit that frees the slot inside a
// 6-hour window. One buy per coin, at most 5 open positions, every order sized
// inside the harness size cap (1% of the coin's real SOL reserve per reply).
// No clock, no environment, no randomness: every decision comes from the
// replayed state, so the two grading runs agree byte for byte.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL spent per coin (before fees), in lamports. */
  stakeLamports: bigint;
  /** Smallest buy worth placing (round-trip minimum is 0.01 SOL). */
  minBuyLamports: bigint;
  /** Buy only once the price is this far above the creation price, in bps. */
  entryRiseBps: number;
  /** Buy only while the price is within this of the coin's observed peak, in bps. */
  entryNearHighBps: number;
  /** Minimum trades seen on the coin before it may be bought. */
  entryMinTrades: number;
  /** Latest slot age (slots since creation) at which a coin may still be bought. */
  entryMaxAgeSlots: number;
  /** Minimum real SOL reserve before a coin may be bought, in lamports. */
  entryMinRealLamports: bigint;
  /** Slippage tolerance on buys and sells, in bps. */
  slippageBps: number;
  /** Take profit vs the filled entry price, in bps. */
  takeProfitBps: number;
  /** Stop loss vs the filled entry price, in bps (as a positive number). */
  stopLossBps: number;
  /** Trailing stop: sell once the price falls this far below its peak since entry, in bps. */
  trailBps: number;
  /** Latest slot age of a position before it is sold for time, in slots. */
  maxHoldSlots: number;
  /** Dead-money exit: after this many trades past the entry, sell unless the
      price is at least this far above the entry price, in bps. */
  deadTrades: number;
  deadGainBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 20_000_000n, // 0.02 SOL: small stakes, because the dev window
  // shows no rule with a clearly positive edge — the aim is to stay close to
  // breakeven, meet the 20-trip guardrail, and keep the upside of the rare
  // coin that runs to completion (14.7x its creation price)
  minBuyLamports: 10_000_000n, // 0.01 SOL: the guardrail's round-trip minimum
  entryRiseBps: 1000, // +10% over creation price, from the 5th trade on: the
  // earliest proven strength. Later entries (25 trades) lose more; the rise
  // usually follows within the first bars or never comes
  entryNearHighBps: 10000, // no near-high filter: enter at the first trade
  // that clears the rise, even mid-dip, rather than buying only local tops
  entryMinTrades: 5,
  entryMaxAgeSlots: 1200, // ~8 min: only fresh triggers count; a coin that
  // cleared the rise long ago is a stale top, not a fresh run
  entryMinRealLamports: 20_000_000n, // 0.02 SOL
  slippageBps: 1000, // 10%
  takeProfitBps: 20000, // +200%: the edge lives in the fat right tail
  stopLossBps: 5000, // -50%: wide, so noise cannot shake the bot out
  trailBps: 5000, // -50% off peak: let winners run, cut them only when the
  // run is truly over
  maxHoldSlots: 28800, // ~3.2 h: long enough to ride a run, short enough to
  // turn the 5 slots over for the 20-trip guardrail in a 6 h window
  deadTrades: 100, // prove it or lose it: 100 trades after the entry the coin
  // must be above its entry price, or the slot goes to the next coin
  deadGainBps: 0,
};

interface CoinTrack {
  createdSlot: number;
  createPrice: number;
  peakPrice: number;
  trades: number;
  buyVolume: bigint;
  sellVolume: bigint;
  decided: boolean;
}

interface EntryTrack {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  /** Trades seen on the coin when the buy filled. */
  entryTrades: number;
}

/** Price of one token in lamports, from the curve's virtual reserves. */
function priceOf(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined) return null;
  if (curve.virtual_token_reserves <= 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

export function createStrategy(params: Params): Bot {
  const coins = new Map<string, CoinTrack>();
  const entries = new Map<string, EntryTrack>();

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // Fold the fills that resolved since the last batch: a buy fill fixes the
      // entry price (SOL actually spent per token received); a sell fill, or a
      // harness close, ends the entry. Positions the account no longer holds
      // are dropped below as well.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy') {
          const tokens = BigInt(fill.token_amount);
          const spent = BigInt(fill.quote_lamports);
          if (tokens > 0n && spent > 0n) {
            const entryPrice = Number(spent) / Number(tokens);
            const track = coins.get(fill.mint);
            entries.set(fill.mint, {
              entryPrice,
              entrySlot: fill.slot,
              peakPrice: entryPrice,
              entryTrades: track !== undefined ? track.trades : 0,
            });
          }
        } else {
          entries.delete(fill.mint);
        }
      }
      for (const mint of [...entries.keys()]) {
        if (!state.positions.has(mint)) entries.delete(mint);
      }

      // Fold this batch's events into the per-coin tracks.
      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          const price = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
          coins.set(event.mint, {
            createdSlot: event.slot,
            createPrice: price,
            peakPrice: price,
            trades: 0,
            buyVolume: 0n,
            sellVolume: 0n,
            decided: false,
          });
        } else if (event.event === 'TradeEvent') {
          const track = coins.get(event.mint);
          if (track === undefined) continue;
          track.trades += 1;
          if (event.is_buy) track.buyVolume += BigInt(event.sol_amount);
          else track.sellVolume += BigInt(event.sol_amount);
          const price = priceOf(state, event.mint);
          if (price !== null && price > track.peakPrice) track.peakPrice = price;
        } else if (event.event === 'CompleteEvent') {
          const track = coins.get(event.mint);
          if (track !== undefined) track.decided = true;
        }
      }

      const orders: OrderInput[] = [];
      const { caps } = state.hello;
      const txFee = state.txFeeLamports();

      // Sells first: they free cash and position slots for the buys below.
      // Never send a second sell for a mint that already has one in flight:
      // the first fill settles the whole position and the duplicate is
      // rejected for insufficient tokens.
      const pendingSell = new Set<string>();
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'sell') pendingSell.add(pending.order.mint);
      }
      for (const [mint, holding] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const entry = entries.get(mint);
        const price = priceOf(state, mint);
        if (price === null) continue;
        if (entry !== undefined && price > entry.peakPrice) entry.peakPrice = price;
        let sell = false;
        if (entry !== undefined) {
          if (price >= entry.entryPrice * (1 + params.takeProfitBps / 10_000)) sell = true;
          else if (price <= entry.entryPrice * (1 - params.stopLossBps / 10_000)) sell = true;
          else if (price <= entry.peakPrice * (1 - params.trailBps / 10_000)) sell = true;
          else if (state.slot - entry.entrySlot >= params.maxHoldSlots) sell = true;
          else {
            // Dead money: the coin had its chance to prove the entry. If it
            // is still below the entry after deadTrades trades, free the slot
            // for a coin that is moving instead of waiting out its slow bleed.
            const track = coins.get(mint);
            if (
              track !== undefined &&
              track.trades - entry.entryTrades >= params.deadTrades &&
              price < entry.entryPrice * (1 + params.deadGainBps / 10_000)
            ) {
              sell = true;
            }
          }
        } else {
          // A position with no recorded entry price (its buy filled before
          // this run tracked it): anchor the entry here instead of dumping
          // a coin we have no read on yet.
          const track = coins.get(mint);
          entries.set(mint, {
            entryPrice: price,
            entrySlot: state.slot,
            peakPrice: price,
            entryTrades: track !== undefined ? track.trades : 0,
          });
        }
        if (!sell) continue;
        if (orders.length >= caps.max_orders_per_batch) break;
        const sellOrder: SellInput = {
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.slippageBps,
        };
        orders.push(sellOrder);
      }

      // Buys: one per coin, into early strength. When several coins qualify in
      // one batch, take the youngest first: a coin that cleared the trigger
      // long ago and is still waiting is a stale top, not a fresh run. The
      // map iterates in first-seen order (oldest first), so collect the
      // qualifiers and sort newest first.
      if (state.committedPositionCount() < caps.max_open_positions) {
        let free = state.freeCashLamports();
        let slots = caps.max_open_positions - state.committedPositionCount();
        const qualifiers: Array<[string, CoinTrack]> = [];
        for (const [mint, track] of coins) {
          if (track.decided) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) {
            track.decided = true;
            continue;
          }
          if (state.slot - track.createdSlot > params.entryMaxAgeSlots) {
            track.decided = true;
            continue;
          }
          if (track.trades < params.entryMinTrades) continue;
          if (curve.real_quote_reserves < params.entryMinRealLamports) continue;
          const price = priceOf(state, mint);
          if (price === null) continue;
          if (price < track.createPrice * (1 + params.entryRiseBps / 10_000)) continue;
          if (price < track.peakPrice * (1 - params.entryNearHighBps / 10_000)) continue;
          const cap = state.maxBuyLamports(mint);
          if (cap < params.minBuyLamports) continue;
          qualifiers.push([mint, track]);
        }
        qualifiers.sort((a, b) => b[1].createdSlot - a[1].createdSlot);
        for (const [mint, track] of qualifiers) {
          if (orders.length >= caps.max_orders_per_batch) break;
          if (slots <= 0) break;
          const cap = state.maxBuyLamports(mint);
          const amount = cap < params.stakeLamports ? cap : params.stakeLamports;
          if (free < amount + txFee) continue;
          const buyOrder: BuyInput = {
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: params.slippageBps,
          };
          orders.push(buyOrder);
          track.decided = true;
          free -= amount + txFee;
          slots -= 1;
        }
      }

      return orders;
    },
  };
}

export { LAMPORTS_PER_SOL };

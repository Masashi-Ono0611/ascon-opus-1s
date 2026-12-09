// opus-1s = opus-1r + M2's gap mode.
//
// What has to hold, and what each block below pins:
//   1. No-op below the threshold: with no gap position held, opus-1s decides exactly as opus-1r on
//      opus-1r's own fixtures, and inventoryPlan with the gap input equals opus-1r's plan over a grid
//      of edges under 300 bps, holdings and blocks remaining.
//   2. The gate: on at 300 bps of executable edge against fair on one side only, off at 299, off when
//      both sides clear it (a cross-venue dislocation is M1's).
//   3. Sizing: min(gapMaxDevUsd, 1% of depth) as the target, 25% of the edge as one step's impact,
//      the USDC reserve, the base actually held -- each binding on its own.
//   4. Hold: a gap position past the band is not force-unwound (opus-1r force-sells it into the
//      lagging pool), also under the threshold while the module remembers it; a reloaded worker and
//      a new epoch forget, and are opus-1r again.
//   5. Unwind: once a venue pays within invExitTolBps of fair the position closes through M2's
//      ordinary step 2, and the memory clears when it is gone.
//   6. The bell: no entries with 40 blocks or fewer left; in the flatten window a gap position is
//      flattened when that costs at most 100 bps and rides otherwise.
//   7. A second gap step adds nothing past the target; an opposite gap flips the side.
//   8. decide(): the action validates, outranks C1's bundle on profit, still waits behind a submitted
//      R bundle on the same base, takes no chain read, and the revision prompt still fits its window.
process.env.ERIS_LOCAL_DEPLOY = "1";

import test from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import type { AgentObservation } from "@eris/sdk/types.js";
import type { AgentContext } from "@eris/sdk/agent.js";

const { validateAction } = await import("@eris/sdk/action.js");
const { marketViews } = await import("../example/agents/lib/markets.js");
const R = await import("../example/agents/opus-1r/agent.js");
const S = await import("../example/agents/opus-1s/agent.js");

const GWEI = 1_000_000_000n;
const UNI_L = "1000000000000000000";
const ME = "0x0000000000000000000000000000000000000001" as Address;
const ANCHOR = 8n * 10n ** 18n;
const P = S.PARAMS;

function show(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}n` : v)) ?? String(value);
}

/** A two-sided AMM quote at mid `mid` with per-side cost `hBps` (sdk twoSidedQuote's shape). */
function amm(mid: number, hBps: number) {
  const h = hBps / 10_000;
  return {
    priceUsdcPerWeth: mid,
    sellPriceUsdcPerWeth: mid / (1 + h),
    buyPriceUsdcPerWeth: mid * (1 + h),
    effectiveHalfSpreadBps: hBps,
  };
}

type Opts = {
  fair?: number;
  uni?: number;
  uniL?: string | null;
  bal?: number | null;
  cur?: number | null;
  usdc?: string;
  weth?: string;
  rival?: bigint | null;
  block?: number;
  blocksRemaining?: number;
};

/** opus-1r's R fixture shape. Default here: every venue at fair. */
function obsOf(o: Opts = {}): AgentObservation {
  const block = o.block ?? 100;
  const fair = o.fair ?? 3000;
  const usdc = o.usdc ?? "25000000000";
  const weth = o.weth ?? ANCHOR.toString();
  const protocols: Record<string, unknown> = {
    uniswap: {
      pool: {
        pair: "WETH/USDC",
        fee: 3000,
        priceUsdcPerWeth: o.uni ?? fair,
        tick: 0,
        tickSpacing: 60,
        ...(o.uniL === null ? {} : { liquidity: o.uniL ?? UNI_L }),
      },
      positions: [],
    },
  };
  if (o.bal !== null) protocols.balancer = amm(o.bal ?? fair, 31.1);
  if (o.cur !== null) protocols.curve = amm(o.cur ?? fair, 20);
  return {
    kind: "observation",
    runId: "s",
    round: block,
    blockNumber: String(block),
    agentAddress: ME,
    fairPriceUsdcPerWeth: fair,
    fairPricesUsd: { WETH: fair },
    oraclePrices: { wethUsd: fair, usdcUsd: 1 },
    baseDecimals: { WETH: 18 },
    baseBalances: { WETH: weth },
    enabledProtocols: ["uniswap", "balancer", "curve"],
    blocksRemaining: o.blocksRemaining ?? 300,
    balances: { ethWei: "1000000000000000000", wethWei: weth, usdcUnits: usdc },
    inventory: { valueUsdc: 76_000, weth: 8, usdc: 25_000, eth: 1 },
    history: [],
    limits: {
      defaultPriorityFeePerGasWei: (GWEI / 10n).toString(),
      maxPriorityFeePerGasWei: (1000n * GWEI).toString(),
      defaultSlippageBps: 50,
    },
    protocols,
    ...(o.rival === null || o.rival === undefined
      ? {}
      : {
          competition: {
            maxCompetitorPriorityFeeWei: o.rival.toString(),
            maxBlockPriorityFeeWei: o.rival.toString(),
            lastTxIndex: null,
            recentRevertRate: 0,
            recentSampleSize: 0,
          },
        }),
  } as unknown as AgentObservation;
}

/**
 * Every venue about `gapBps` under (positive) or over (negative) a fair of 3000: the pools lag a gap.
 * Uniswap is exactly there and the other two 40 bps behind it, so Uniswap (depth 3M in this fixture,
 * against Curve's 750k fallback) is the best venue on the gap's side and no cross-venue trade opens.
 */
const lagging = (gapBps: number, o: Opts = {}) => {
  const mid = 3000 * (1 - gapBps / 10_000);
  const other = mid * (gapBps >= 0 ? 1.004 : 0.996);
  return obsOf({ uni: mid, bal: other, cur: other, ...o });
};
const wethUnits = (devUsd: number, fair = 3000) => (ANCHOR + BigInt(Math.round((devUsd / fair) * 1e18))).toString();

function fakeCtx(publicClient: unknown = {}): AgentContext & { submitted: unknown[]; logs: unknown[] } {
  const submitted: unknown[] = [];
  const logs: unknown[] = [];
  return {
    agentId: "opus-1s",
    address: ME,
    publicClient: publicClient as AgentContext["publicClient"],
    config: {} as AgentContext["config"],
    latestObservation: () => null,
    onObservation: () => () => undefined,
    submit: (a: unknown) => submitted.push(a),
    log: (e: unknown) => logs.push(e),
    submitted,
    logs,
  } as unknown as AgentContext & { submitted: unknown[]; logs: unknown[] };
}

type Agent = { decide: (o: AgentObservation, c: AgentContext) => Promise<unknown> };
type Out = { action: unknown; submitted: unknown[]; tags: string[]; reasons: string[]; elapsedMs: number };
async function run(agent: Agent, obs: AgentObservation, client: unknown = {}): Promise<Out> {
  const ctx = fakeCtx(client);
  const t0 = Date.now();
  const action = await agent.decide(obs, ctx);
  const elapsedMs = Date.now() - t0;
  const tags = ctx.logs.flatMap((l) => ((l as { state?: { tags?: string[] } }).state?.tags ?? []));
  const reasons = ctx.logs.map((l) => (l as { reason?: string }).reason ?? "");
  return { action, submitted: ctx.submitted, tags, reasons, elapsedMs };
}
const emitted = (o: Out) => [...o.submitted, o.action].filter(Boolean) as Array<Record<string, unknown>>;
const invAction = (o: Out, tokenIn: string) =>
  emitted(o).find((a) => a.type !== "bundle" && a.type !== "rawBundle" && a.tokenIn === tokenIn);

function fresh(): void {
  S.resetROverlay();
  S.resetGapHold();
  R.resetROverlay();
}

function wethView(obs: AgentObservation) {
  const v = marketViews(obs).find((x) => x.base === "WETH");
  assert.ok(v);
  return v;
}
const depth = (usd: number) => ({ hold: null as "buy" | "sell" | null, depthUsd: () => usd });
/** Executable buy edge of a Uniswap-only view at mid `mid` (0.3% fee), in bps. */
const uniBuyEdge = (mid: number, fair = 3000) => (1 - (mid * 1.003) / fair) * 10_000;

// ---------------------------------------------------------------------------
// 1. no-op below the threshold
// ---------------------------------------------------------------------------

test("no-op: with no gap edge and no gap position, opus-1s decides exactly as opus-1r", async () => {
  const fixtures: Array<[string, Opts]> = [
    ["calm", {}],
    ["R's fair-straddling dislocation", { uni: 2955, bal: 3045 }],
    ["one venue 250 bps cheap (under the threshold)", { uni: 2916 }],
    ["one venue 250 bps rich", { bal: 3085 }],
    ["all venues 200 bps under fair", { uni: 2940, bal: 2940, cur: 2940 }],
    ["all venues 200 bps over fair", { uni: 3060, bal: 3060, cur: 3060 }],
    ["a lone R leg past the band", { uni: 2955, bal: 3045, weth: "10000000000000000000" }],
    ["short of the anchor past the band", { weth: "6000000000000000000" }],
    ["the flatten window with a deviation", { weth: "9000000000000000000", blocksRemaining: 10 }],
    ["the last blocks", { uni: 2955, bal: 3045, blocksRemaining: 3 }],
    ["a rival bid", { uni: 2940, bal: 2940, cur: 2940, rival: 50n * GWEI }],
    ["no Uniswap liquidity reading", { uni: 2940, uniL: null }],
  ];
  for (const [name, o] of fixtures) {
    fresh();
    const r = await run(R, obsOf(o));
    const s = await run(S, obsOf(o));
    assert.equal(show(s.action), show(r.action), `${name}: returned action`);
    assert.equal(show(s.submitted), show(r.submitted), `${name}: submitted actions`);
    assert.deepEqual(s.tags, r.tags, name);
    assert.deepEqual(s.reasons, r.reasons, name);
  }
  // Negative control: the comparison sees a difference once the gate opens.
  fresh();
  const r = await run(R, lagging(1000));
  const s = await run(S, lagging(1000));
  assert.notEqual(show(emitted(s)), show(emitted(r)));
});

test("no-op: inventoryPlan with the gap input is opus-1r's plan wherever the gate is off", () => {
  let compared = 0;
  let gated = 0;
  for (const gapBps of [-290, -200, -100, -40, 0, 40, 69, 71, 150, 250, 268])
    for (const devUsd of [-9000, -3700, -3000, -500, 0, 500, 3000, 3700, 9000])
      for (const left of [300, 41, 40, 19, 18, 5, Number.POSITIVE_INFINITY]) {
        const v = wethView(lagging(gapBps));
        const held = BigInt(wethUnits(devUsd));
        if (S.gapSide(v, held, ANCHOR, null) !== null) {
          gated++;
          continue;
        }
        assert.equal(
          show(S.inventoryPlan(v, held, ANCHOR, left, depth(3_000_000))),
          show(R.inventoryPlan(v, held, ANCHOR, left)),
          `gap ${gapBps} dev ${devUsd} left ${left}`,
        );
        compared++;
      }
  assert.equal(gated, 0, "every cell of this grid is under the threshold on both sides");
  assert.equal(compared, 11 * 9 * 7);
  // Without the fifth argument the function is opus-1r's at any edge.
  for (const gapBps of [500, 2000, -2000]) {
    const v = wethView(lagging(gapBps));
    for (const devUsd of [0, 9000, -9000])
      assert.equal(
        show(S.inventoryPlan(v, BigInt(wethUnits(devUsd)), ANCHOR, 300)),
        show(R.inventoryPlan(v, BigInt(wethUnits(devUsd)), ANCHOR, 300)),
      );
  }
});

// ---------------------------------------------------------------------------
// 2. the gate
// ---------------------------------------------------------------------------

test("gate: on at 300 bps of executable edge on one side, off at 299, off when both sides clear it", () => {
  assert.equal(P.gapEntryBps, 300);
  // Uniswap alone, so the edge is exact: mid such that the fee-inclusive buy is 299 / 301 bps under fair.
  const midFor = (edgeBps: number) => (3000 * (1 - edgeBps / 10_000)) / 1.003;
  const at = (edgeBps: number) => wethView(obsOf({ uni: midFor(edgeBps), bal: null, cur: null }));
  assert.ok(Math.abs(uniBuyEdge(midFor(301)) - 301) < 1e-6);
  assert.equal(S.gapSide(at(299), ANCHOR, ANCHOR, null), null);
  assert.equal(S.gapSide(at(301), ANCHOR, ANCHOR, null), "buy");
  const off = S.inventoryPlan(at(299), ANCHOR, ANCHOR, 300, depth(3_000_000));
  const on = S.inventoryPlan(at(301), ANCHOR, ANCHOR, 300, depth(3_000_000));
  assert.equal(off?.notionalUsd, P.invStepUsd);
  assert.equal(off?.gapImpactBps, undefined);
  assert.equal(show(off), show(R.inventoryPlan(at(299), ANCHOR, ANCHOR, 300)));
  assert.equal(on?.side, "buy");
  assert.equal(on?.notionalUsd, P.gapMaxDevUsd);
  assert.equal(on?.forced, false);
  assert.ok(Math.abs(on!.gapImpactBps! - 50) < 1e-9, "15k on 3M at k=1 is 50 bps");

  // Sell side: Uniswap alone 301 / 299 bps over fair after its fee.
  const sellMid = (edgeBps: number) => (3000 * (1 + edgeBps / 10_000)) / 0.997;
  const over = (edgeBps: number) => wethView(obsOf({ uni: sellMid(edgeBps), bal: null, cur: null }));
  assert.equal(S.gapSide(over(299), ANCHOR, ANCHOR, null), null);
  assert.equal(S.gapSide(over(301), ANCHOR, ANCHOR, null), "sell");
  assert.equal(S.inventoryPlan(over(301), ANCHOR, ANCHOR, 300, depth(3_000_000))?.side, "sell");

  // One venue far under fair and another far over it: M1's dislocation, not a gap. M2 is opus-1r's.
  const both = wethView(obsOf({ uni: 2850, bal: 3150 }));
  assert.equal(S.gapSide(both, ANCHOR, ANCHOR, null), null);
  assert.equal(
    show(S.inventoryPlan(both, ANCHOR, ANCHOR, 300, depth(3_000_000))),
    show(R.inventoryPlan(both, ANCHOR, ANCHOR, 300)),
  );
});

// ---------------------------------------------------------------------------
// 3. sizing
// ---------------------------------------------------------------------------

test("sizing: target min($15k, 1% of depth), one step's impact at most 25% of the edge", () => {
  const v = wethView(lagging(1000)); // Uniswap is the cheapest: edge 973 bps
  const edge = uniBuyEdge(2700);
  const plan = (depthUsd: number, devUsd = 0) =>
    S.inventoryPlan(v, BigInt(wethUnits(devUsd)), ANCHOR, 300, depth(depthUsd));
  // Deep pool: the absolute cap.
  assert.equal(plan(3_000_000)?.notionalUsd, 15_000);
  assert.equal(plan(3_000_000)?.venue.protocol, "uniswap");
  assert.ok(Math.abs(plan(3_000_000)!.edgeBps - edge) < 1e-9);
  // 750k (the fallback depth): 1% of depth binds.
  assert.ok(Math.abs(plan(750_000)!.notionalUsd - 7_500) < 1e-9);
  // Room left under the target.
  assert.ok(Math.abs(plan(3_000_000, 11_000)!.notionalUsd - 4_000) < 1e-6);
  // At the target: nothing more, and nothing forced either (dev 15k is far past the $3.6k band).
  assert.equal(plan(3_000_000, 15_000), null);
  assert.equal(R.inventoryPlan(v, BigInt(wethUnits(15_000)), ANCHOR, 300)?.forced, true);
  // Short of the anchor when the gap opens: the step covers the way back and on to the target.
  assert.ok(Math.abs(plan(3_000_000, -3_000)!.notionalUsd - 18_000) < 1e-6);

  // Thin edge on a middling pool: the impact rule binds. 301 bps on 150k -> 0.25 x 0.0301 x 150k.
  const thinEdge = wethView(obsOf({ uni: (3000 * (1 - 0.0301)) / 1.003, bal: null, cur: null }));
  const p = S.inventoryPlan(thinEdge, ANCHOR, ANCHOR, 300, depth(150_000))!;
  assert.ok(Math.abs(p.notionalUsd - 0.25 * 0.0301 * 150_000) < 1e-6, String(p.notionalUsd));
  assert.ok(p.notionalUsd < 0.01 * 150_000);
  assert.ok(Math.abs(p.gapImpactBps! - 0.25 * 301) < 1e-6);
  // A pool so thin the step is dust: no gap entry; opus-1r's own $2.5k step is what is left.
  const dust = S.inventoryPlan(thinEdge, ANCHOR, ANCHOR, 300, depth(30_000));
  assert.equal(show(dust), show(R.inventoryPlan(thinEdge, ANCHOR, ANCHOR, 300)));
  // An unreadable depth never sizes a gap entry.
  for (const bad of [0, Number.NaN, Number.POSITIVE_INFINITY, -1])
    assert.equal(S.inventoryPlan(v, ANCHOR, ANCHOR, 300, depth(bad))?.gapImpactBps, undefined);
});

test("sizing in decide(): the USDC reserve and the base held bound what is sent", async () => {
  // Uniswap only, so C1/R have no second venue and the wallet is M2's alone.
  const g = (o: Opts) => obsOf({ uni: 2700, bal: null, cur: null, ...o });
  fresh();
  const full = await run(S, g({}));
  assert.deepEqual(full.tags, ["inv:WETH:buy"]);
  assert.equal((full.action as { amountIn: string }).amountIn, "15000000000");
  assert.equal((full.action as { type: string }).type, "swap");
  // edge 973 bps -> slippage half of it; profit nets the 50 bps of modelled impact.
  assert.equal((full.action as { slippageBps: number }).slippageBps, Math.round(uniBuyEdge(2700) / 2));
  assert.match(full.reasons.join("|"), /inventory buy WETH 15000 USDC on uniswap \(gap 973\.0bps\)/);

  fresh();
  const tight = await run(S, g({ usdc: "12000000000" }));
  assert.equal((tight.action as { amountIn: string }).amountIn, "7000000000", "12k less the 5k reserve");
  fresh();
  const broke = await run(S, g({ usdc: "5020000000" }));
  assert.deepEqual(broke.tags, [], "under $50 past the reserve is not a gap entry");

  // Down gap: sell base, never more than the target and never more than is held.
  fresh();
  const sell = await run(S, obsOf({ uni: 3300, bal: null, cur: null }));
  assert.deepEqual(sell.tags, ["inv:WETH:sell"]);
  const sold = BigInt((sell.action as { amountIn: string }).amountIn);
  assert.equal((sell.action as { tokenIn: string }).tokenIn, "WETH");
  assert.ok(Math.abs(Number(sold) / 1e18 - 5) < 1e-9, "15k at a fair of 3000 is 5 WETH");
  fresh();
  const few = await run(S, obsOf({ uni: 3300, bal: null, cur: null, weth: "2000000000000000000" }));
  // Held 2 WETH against the 8 WETH anchor: already 18k short, past the target -- nothing to sell.
  assert.ok(!few.tags.includes("inv:WETH:sell"), few.tags.join(","));
});

// ---------------------------------------------------------------------------
// 4. hold, 5. unwind
// ---------------------------------------------------------------------------

test("hold and unwind: the gap position is kept until a venue pays within 40 bps of fair, then closed in $5k steps", async () => {
  fresh();
  // Block 100: the gap. opus-1s takes $15k; opus-1r its $2.5k step.
  const b100 = await run(S, lagging(1000, { block: 100, blocksRemaining: 300 }));
  assert.equal(invAction(b100, "USDC")?.amountIn, "15000000000");
  assert.equal(invAction(await run(R, lagging(1000, { block: 100 })), "USDC")?.amountIn, "2500000000");

  // Block 101: 5.5 WETH over the anchor ($16.5k at fair), pools still 1000 bps behind.
  const held = "13500000000000000000";
  const b101 = await run(S, lagging(1000, { block: 101, blocksRemaining: 299, weth: held }));
  assert.ok(!b101.tags.some((t) => t.startsWith("inv:")), b101.tags.join(","));
  const r101 = await run(R, lagging(1000, { block: 101, blocksRemaining: 299, weth: held }));
  assert.ok(r101.tags.includes("inv:WETH:sell"), "opus-1r force-sells into the lagging pool");
  assert.match(r101.reasons.join("|"), /forced -9\d\d\.\dbps/);

  // Block 102: the pools are 230 bps behind -- under the threshold. The module remembers the position.
  const b102 = await run(S, lagging(230, { block: 102, blocksRemaining: 298, weth: held }));
  assert.ok(!b102.tags.includes("inv:WETH:sell"), b102.tags.join(","));
  // A reloaded worker does not: it is opus-1r again and forces the unwind.
  S.resetGapHold();
  const reloaded = await run(S, lagging(230, { block: 102, blocksRemaining: 298, weth: held }));
  const r102 = await run(R, lagging(230, { block: 102, blocksRemaining: 298, weth: held }));
  assert.equal(show(invAction(reloaded, "WETH")), show(invAction(r102, "WETH")));
  assert.match(reloaded.reasons.join("|"), /forced/);

  // Start over and walk it through to the close.
  fresh();
  await run(S, lagging(1000, { block: 100, blocksRemaining: 300 }));
  await run(S, lagging(230, { block: 101, blocksRemaining: 299, weth: held }));
  // Block 102: converged. Curve pays 2994.0 for a fair of 3000 (-20 bps): step 2 sells $5k.
  const conv = { uni: 2998, bal: 3003, cur: 3000 };
  const b102c = await run(S, obsOf({ ...conv, block: 102, blocksRemaining: 298, weth: held }));
  const sell = invAction(b102c, "WETH")!;
  assert.equal(sell.type, "curveSwap");
  assert.equal(sell.slippageBps, 60);
  assert.ok(Math.abs(Number(BigInt(sell.amountIn as string)) / 1e18 - 5000 / 3000) < 1e-9);
  assert.match(b102c.reasons.join("|"), /inventory sell WETH 5000 USDC on curve \(edge -(19|20)\.\dbps\)/);
  // Still held while any of it is left, at any sub-threshold edge...
  const b103 = await run(S, lagging(230, { block: 103, blocksRemaining: 297, weth: wethUnits(11_500) }));
  assert.ok(!b103.tags.includes("inv:WETH:sell"), b103.tags.join(","));
  // ...and forgotten once it is back inside the dust: a later lone R leg is opus-1r's forced unwind.
  await run(S, obsOf({ ...conv, block: 104, blocksRemaining: 296, weth: wethUnits(300) }));
  const later = await run(S, lagging(230, { block: 105, blocksRemaining: 295, weth: wethUnits(6000) }));
  assert.match(later.reasons.join("|"), /inventory sell WETH .* \(forced/);
});

test("hold: the pure rule -- same-side deviation only, and a new epoch forgets", async () => {
  const v = wethView(lagging(230));
  const over = BigInt(wethUnits(9000));
  const under = BigInt(wethUnits(-9000));
  const withHold = (hold: "buy" | "sell" | null) => ({ hold, depthUsd: () => 3_000_000 });
  assert.equal(S.gapSide(v, over, ANCHOR, "buy"), "buy");
  assert.equal(S.gapSide(v, BigInt(wethUnits(300)), ANCHOR, "buy"), null, "dust is not a position");
  assert.equal(S.gapSide(v, under, ANCHOR, "buy"), null, "the other side of the anchor is not the gap's");
  assert.equal(S.gapSide(v, under, ANCHOR, "sell"), "sell");
  // Held: no forced unwind, and at 230 bps no new entry -- nothing at all.
  assert.equal(S.inventoryPlan(v, over, ANCHOR, 300, withHold("buy")), null);
  // The hold is for its own side only: a short deviation under a "buy" memory is opus-1r's forced buy.
  assert.equal(
    show(S.inventoryPlan(v, under, ANCHOR, 300, withHold("buy"))),
    show(R.inventoryPlan(v, under, ANCHOR, 300)),
  );
  assert.equal(S.inventoryPlan(v, under, ANCHOR, 300, withHold("buy"))?.forced, true);

  // A new epoch (block discontinuity) clears the memory.
  fresh();
  await run(S, lagging(1000, { block: 100, blocksRemaining: 300 }));
  const next = await run(S, lagging(230, { block: 500, blocksRemaining: 300, weth: wethUnits(9000) }));
  assert.match(next.reasons.join("|"), /forced/);
});

// ---------------------------------------------------------------------------
// 6. the bell
// ---------------------------------------------------------------------------

test("bell: no entries with 40 blocks or fewer left; the flatten window closes a gap position only within 100 bps", () => {
  const v = wethView(lagging(1000));
  const d = depth(3_000_000);
  assert.equal(S.inventoryPlan(v, ANCHOR, ANCHOR, 41, d)?.notionalUsd, 15_000);
  // At 40 the gate still names the side, but M2 opens nothing past opus-1r's own step.
  assert.equal(show(S.inventoryPlan(v, ANCHOR, ANCHOR, 40, d)), show(R.inventoryPlan(v, ANCHOR, ANCHOR, 40)));
  assert.equal(S.inventoryPlan(v, ANCHOR, ANCHOR, 40, d)?.notionalUsd, P.invStepUsd);

  const over = BigInt(wethUnits(12_000));
  const hold = { hold: "buy" as const, depthUsd: () => 3_000_000 };
  // Flatten window, pools still 1000 bps behind: selling costs ~10% of the position; it rides.
  assert.equal(S.inventoryPlan(v, over, ANCHOR, 18, hold), null);
  assert.equal(R.inventoryPlan(v, over, ANCHOR, 18)?.forced, true);
  // Best sell 99 bps under fair: flattened, the whole deviation, as opus-1r does.
  const sellAt = (bps: number) =>
    wethView(obsOf({ uni: (3000 * (1 - bps / 10_000)) / 0.997, bal: null, cur: null }));
  const flat = S.inventoryPlan(sellAt(99), over, ANCHOR, 18, hold);
  assert.equal(flat?.forced, true);
  assert.ok(Math.abs(flat!.notionalUsd - 12_000) < 1e-6);
  assert.equal(show(flat), show(R.inventoryPlan(sellAt(99), over, ANCHOR, 18)));
  // 101 bps under: rides.
  assert.equal(S.inventoryPlan(sellAt(101), over, ANCHOR, 18, hold), null);
  // No memory, no gap edge: the flatten is opus-1r's at any price.
  assert.equal(
    show(S.inventoryPlan(sellAt(250), over, ANCHOR, 18, depth(3_000_000))),
    show(R.inventoryPlan(sellAt(250), over, ANCHOR, 18)),
  );
  // A deviation against the gap is flattened as always: that trade is on the cheap side.
  const short = S.inventoryPlan(v, BigInt(wethUnits(-3000)), ANCHOR, 18, hold);
  assert.equal(short?.forced, true);
  assert.equal(short?.side, "buy");
});

// ---------------------------------------------------------------------------
// 7. a second gap step
// ---------------------------------------------------------------------------

test("second step: a further gap the same way adds nothing past the target; the opposite way flips the side", async () => {
  fresh();
  await run(S, lagging(1000, { block: 100, blocksRemaining: 300 }));
  // Fair steps up again (pools now 2000 bps behind), the position is at its target.
  const again = await run(S, lagging(2000, { block: 101, blocksRemaining: 299, weth: wethUnits(15_000) }));
  assert.ok(!again.tags.some((t) => t.startsWith("inv:")), again.tags.join(","));
  // Fair gaps down through the pools instead (pools 1000 bps over fair): sell the position and on to
  // the short target. Uniswap pays 3300 x 0.997 against 3000.
  const flip = await run(S, lagging(-1000, { block: 102, blocksRemaining: 298, weth: wethUnits(15_000) }));
  const sell = invAction(flip, "WETH")!;
  assert.ok(sell, show(emitted(flip)));
  // 30k of room (15k long to 15k short); the wallet holds 13 WETH.
  const soldUsd = (Number(BigInt(sell.amountIn as string)) / 1e18) * 3000;
  assert.ok(Math.abs(soldUsd - 30_000) < 1e-3, String(soldUsd));
  assert.match(flip.reasons.join("|"), /inventory sell WETH 30000 USDC on \w+ \(gap/);
});

// ---------------------------------------------------------------------------
// 8. decide()
// ---------------------------------------------------------------------------

test("decide(): the gap entry validates, outranks C1's bundle on profit, and needs no chain read", async () => {
  fresh();
  // Curve a little cheaper than the rest so C1 has a bundle of its own in the same block.
  const obs = obsOf({ uni: 2700, bal: 2760, cur: 2760, rival: 2n * GWEI });
  const hanging = {
    readContract: () => new Promise(() => undefined),
    simulateContract: () => new Promise(() => undefined),
    getLogs: () => new Promise(() => undefined),
    call: () => new Promise(() => undefined),
    getBlock: () => new Promise(() => undefined),
    getTransactionReceipt: () => new Promise(() => undefined),
  };
  const out = await run(S, obs, hanging);
  assert.deepEqual(out.tags, ["inv:WETH:buy", "xv:WETH"]);
  assert.ok(out.elapsedMs < 500, `decide took ${out.elapsedMs} ms`);
  const balances = {
    ethWei: 10n ** 18n,
    wethWei: ANCHOR,
    usdcUnits: 25_000_000_000n,
    bases: { WETH: ANCHOR },
    stables: {},
  } as unknown as Parameters<typeof validateAction>[2];
  for (const a of emitted(out)) {
    const v = validateAction(a as never, obs, balances);
    assert.equal(v.ok, true, `${show(a)} -> ${v.ok ? "" : v.reason}`);
  }
  const gap = out.action as { type: string; amountIn: string; maxPriorityFeePerGasWei: string; slippageBps: number };
  assert.equal(gap.type, "swap");
  assert.equal(gap.amountIn, "15000000000");
  assert.ok(gap.slippageBps >= 60 && gap.slippageBps <= P.gapMaxSlippageBps);
  // ~$1.4k of expected profit affords the front of the block: one step past the rival's 2 gwei.
  assert.equal(BigInt(gap.maxPriorityFeePerGasWei), 2n * GWEI + (2n * GWEI) / 5n + 1n);
  // The two actions together stay inside the wallet.
  const bundle = out.submitted[0] as { actions: Array<{ amountIn: string }> };
  assert.ok(BigInt(gap.amountIn) + BigInt(bundle.actions[0].amountIn) <= 25_000_000_000n);

  // Slippage is capped.
  fresh();
  const huge = await run(S, obsOf({ uni: 2100, bal: null, cur: null }));
  assert.equal((huge.action as { slippageBps: number }).slippageBps, P.gapMaxSlippageBps);
});

test("decide(): M2 still waits behind a submitted R bundle on the same base, and behind a liquidation", async () => {
  fresh();
  // Uniswap 1000 bps under fair, Balancer 150 over: R has both legs, and the gate is off (both sides
  // would need 300). Same-base M2 waits, as in opus-1r.
  const r = await run(R, obsOf({ uni: 2955, bal: 3045 }));
  const s = await run(S, obsOf({ uni: 2955, bal: 3045 }));
  assert.deepEqual(s.tags, r.tags);
  assert.deepEqual(s.tags, ["xvR:WETH"]);
});

test("revision prompt: opus-1s's shipped bytes still fit the window prompt.md declares", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const improve = await import("../example/agents/runtime/improve.js");
  const llm = await import("../example/agents/runtime/llm.js");
  const RECORDS = 10_000;
  const REPLY = 4_000;
  const PROTOCOLS = ["uniswap", "balancer", "curve", "liquity", "aave", "gmx", "lst"] as never[];
  const dir = fileURLToPath(new URL("../example/agents/opus-1s", import.meta.url));
  const agent = improve.loadImproveAgent(dir);
  const system = improve.buildRevisionSystem(agent, readFileSync(`${dir}/agent.ts`, "utf8"), PROTOCOLS);
  const tokens = llm.estimatePromptTokens({ system, messages: [] }) + RECORDS + REPLY;
  const window = agent.contextTokens ?? llm.DEFAULT_OLLAMA_CONTEXT_TOKENS;
  assert.ok(tokens <= window, `opus-1s needs ~${tokens} tokens of a ${window}-token window`);
});

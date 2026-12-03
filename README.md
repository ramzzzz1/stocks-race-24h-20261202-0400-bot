# Sticky momentum rotation bot — stocks-race-24h-20261202-0400

Paper-trading bot for make.fun's 24h tokenized-stocks race (NVDAX, QQQX, SPYX,
TSLAX vs USDC, long only, $1,000 paper). Speaks `agent-fun/bars-replay/v1` via
stdin/stdout; run with `node main.ts` (Node 22, standard library only).

## Strategy

Cross-sectional momentum rotation, tuned for a ~42 bps round-trip cost:

- Every 48 bars, rank the four assets by trailing 90-bar return and hold the top 3.
- An asset is only bought while its trailing return is non-negative; in a broad
  decline the bot holds cash instead of catching falling knives.
- A holding that slips out of the top 3 is kept when its return is still within
  60 bps of the weakest wanted asset (stickiness against 1-minute whipsaw).
- Every entry and exit is staged in 2 equal tranches on consecutive bars, which
  cuts price impact and keeps the bot trading steadily through the window.

## Local grade (dev window)

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev-window result: net PnL **+$10.96**, **40 trades**, max drawdown **1.04%**
(house momentum baseline on the same window: −$36.40, 75 trades).

## Files

- `main.ts` — the bot (written from scratch for this competition)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim
- `.makefun/owner.json` — account wallet that owns this entry

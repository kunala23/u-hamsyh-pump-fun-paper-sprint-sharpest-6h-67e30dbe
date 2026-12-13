# Strategy

Paper-only replay trading on pump.fun bonding curves (10 SOL paper capital,
6-hour final window). Nothing here trades real funds.

## Entries

- Only mints that traded in the current batch, never re-buying a sold mint.
- Liquidity first: real SOL reserves at least 6 SOL (relaxed late in the
  window only if the 20-coin round-trip guardrail is still unmet) and at
  most 70 SOL, avoiding both thin curves and near-graduation completes.
- Broad momentum: at least 18 trades and 8 distinct recent buyers, at least
  64% of recent window volume on the buy side, price up at least 20% over
  the last ~24 trades but not more than 90%, no more than 12% off the window
  peak, and no single trade dominating window volume.
- Size is small and capped: target about 0.22–0.34 SOL, never above 0.99% of
  real reserves (the harness cap is 1%) and never above 4% of cash.

## Exits

- Stop-loss at -9%, take-profit at +28%.
- Trailing stop once up 15%: sell on a 10% fall from the peak.
- Time stop after about 1,800 slots; sell-flow reversal exit when recent
  buying collapses below 30% of volume well off the peak.
- No new entries after about 47,000 slots; flatten everything by about
  52,500 slots so round trips complete inside the window.

## Risk notes

Curve fees (~1.25% per side) plus the fixed transaction fee mean a trade
must move several percent just to break even, which is why entries demand
strong, broad momentum and exits are mechanical rather than hopeful.

# Confirmed entry feed v1 (opt-in)

Deploy the matching h00k.top producer first, then test both sides in paper mode.
No code in this integration enables automatic entries, changes leverage, raises signal age,
lowers score requirements or replays old trade instructions.

After tests, set these variables in the protected bot deployment environment:
- HOOK_CONFIRMED_FEED=1
- HOOK_CONFIRMED_JOURNAL=1
- HOOK_CONFIRMED_TOKEN: same secret as h00k.top (at least 32 chars), never commit or print
- HOOK_CONFIRMED_WS=1 (optional hints; polling remains independent)

The bot persists receipt IDs and latest attempted auto-entry outcome per event and mode in
its existing SQLite database. Receipt means verified transport, not acceptance or execution.
Historical observations are never used for orders. Only fresh current REST snapshots authorize
entries. WebSocket hints obey existing refresh throttling and never authorize entries themselves.

Authenticated /api/state:
- scanner.sourceCoverage[].upstream: scanned coins/patterns, confirmed count, candidate limit,
  statuses and overlapping upstream rejection reasons.
- scanner.sourceCoverage[].rejectionCounts and eligiblePatterns: downstream filters.
- scanner.sourceReceipts: 72h received/acknowledged/pending counts, error and WebSocket state;
  decisions.totals and decisions.recent (up to 100) report actual automatic attempts and latest
  outcome by mode. This is not a count of all rejected formations.
- autoBlockReason, monitorHealth, settings.autoEntries and current mode: determine whether
  automatic entries can run. Do not expose credentials or full /api/state publicly.

Run npm run typecheck, npm test and npm run build before enabling. Check duplicate and stale
signals, database restart, partial ACK, malformed response, service outage, WS reconnect,
paper-mode position creation and reason for refusal. Actual 72h recall and performance require
a measurement period on both deployments. No full-market guarantee: the producer still scans
its bounded universe. Restore the previous release and disable the new flags if integration fails.

## Rotating producer mode

When the producer uses HOOK_CONFIRMED_ROTATING_SCAN=1, match its configured exchange,
timeframes and minimum volume. The bot detects rotation from the validated response metadata.
No new bot-side scanner, leverage changes or risk changes are introduced.
The last usable snapshot must refer to the current latest closed candle. The bot immediately
expires it when the next candle closes; it will not execute old rows while the producer warms up.
WebSocket hints or an expired rotating snapshot allow refresh at a minimum 5s interval, only
after a cache-only rotation response was verified. Legacy endpoint polling remains throttled.
HTTP errors retain independent backoff and in-flight jobs remain coalesced.

Read scanner.sourceCoverage[].upstream.rotationCoverage to compare the eligible catalog
with actual latest-close checks. Never interpret an empty current snapshot as proof of zero
opportunities in unscanned instruments. Rotation is bounded and cannot guarantee full
per-minute coverage; test the selected markets under VPS load before live use.

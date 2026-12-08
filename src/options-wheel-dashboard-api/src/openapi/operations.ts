// The operations of the API's OpenAPI document: one per route the API serves, with the wheel's tags, summaries,
// descriptions, operation ids, parameters, bodies and status codes.
import {
  arrayOf,
  badRequest,
  conflict,
  date,
  int32,
  int64,
  notFound,
  nullableRef,
  ok,
  type Operation,
  pathId,
  query,
  ref,
  text,
} from "./schema.js";

/** Every operation the document describes, in the wheel's order. */
export const operations: readonly Operation[] = [
  {
    method: "post",
    path: "/api/scanner/runs",
    tag: "Scanner",
    summary: "Start a scan with a ScanFilter document.",
    description:
      "The body is a ScanFilter document (`GET /api/scanner/filter-schema`); a field it breaks is refused under its name (`cash`, `entry.minDelta`), and JSON that does not parse under `body`. The scan runs in the background: the answer is the stored run, `running`, and `Location` names the route to read it at. A scan already running is 409. The scheduled scan repeats the newest run's filter (D-5).",
    operationId: "StartScan",
    body: { schema: ref("ScanFilter"), required: true },
    responses: {
      202: ok("Accepted", "application/json", ref("ScanRunView")),
      400: badRequest(),
      409: conflict(),
    },
  },
  {
    method: "get",
    path: "/api/scanner/runs/latest",
    tag: "Scanner",
    summary: "Read the newest scan that has ended.",
    description:
      "The run with its filter, the entry rules it chose under, how many tickers it read of how many, and each ticker listed with its best put, every input it was chosen on and its 90 closes and liquidity series, highest projected annualized return first. `partial` means it stopped short, and `stopReason` says why (FR-4). When it began where the scan before it, with the same filter, stopped short, the list also holds what that scan and the ones it resumed from listed, back to the scan that began at the top of the alphabet or until they come round to where the newest stopped: each ticker from the newest scan that read it, with its `runId`, and `slices` names each scan and the stretch it read. 404 before the first scan ends.",
    operationId: "GetLatestScan",
    responses: {
      200: ok("OK", "application/json", ref("ScanRunView")),
      404: notFound(),
    },
  },
  {
    method: "get",
    path: "/api/scanner/runs/{runId}",
    tag: "Scanner",
    summary: "Read one scan, running or not.",
    description:
      "The run as `GetLatestScan` shows it, on its own: `slices` holds only this run. 404 when none has that id.",
    operationId: "GetScan",
    parameters: [pathId("runId")],
    responses: {
      200: ok("OK", "application/json", ref("ScanRunView")),
      404: notFound(),
    },
  },
  {
    method: "get",
    path: "/api/scanner/schedule",
    tag: "Scanner",
    summary: "When the scheduled scan runs next.",
    description:
      "Whether the schedule is on, its interval, the next slot in market hours (null when it is off or no scan has run, since it repeats the newest run's filter) and whether a scan is running now.",
    operationId: "GetScanSchedule",
    responses: {
      200: ok("OK", "application/json", ref("ScanScheduleView")),
    },
  },
  {
    method: "get",
    path: "/api/scanner/filter-schema",
    tag: "Scanner",
    summary: "The ScanFilter document's JSON Schema.",
    description: "The one schema the API validates a filter with and the dashboard builds it from (FR-6, D-7).",
    operationId: "GetScanFilterSchema",
    responses: {
      200: ok("OK", "application/schema+json", text()),
    },
  },
  {
    method: "get",
    path: "/api/positions/cycles",
    tag: "Positions",
    summary: "List Wheel cycles, newest first.",
    description:
      "Each cycle with its legs, net premium, cost basis, breakeven and, while open, its four cutoff levels against the latest prices and which have been hit. `state` is `open`, `closed`, `void` or omitted for every cycle (open and closed leave void cycles out); `limit` defaults to 50, at most 200; pass the response's `nextCursor` as `cursor` for the next page. A price the market-data provider could not give is null.",
    operationId: "ListCycles",
    parameters: [query("state", text()), query("limit", int32()), query("cursor", int64())],
    responses: {
      200: ok("OK", "application/json", ref("CyclePage")),
      400: badRequest(),
    },
  },
  {
    method: "post",
    path: "/api/positions/cycles",
    tag: "Positions",
    summary: "Open a cycle with the cash-secured put that starts it.",
    description:
      "Records a put already sold at the broker; nothing is sent to the broker (D-8). `ruleSetId` omitted uses the default rule set. A wrong or missing term is refused on its field (`underlying`, `kind`, `strike`, `expiry`, `contracts`, `premiumPerShare`, `fees`, `filledAt`, `ruleSetId`, `scanCandidateId`).",
    operationId: "OpenCycle",
    body: { schema: ref("OpenCycleRequestBody"), required: true },
    responses: {
      201: ok("Created", "application/json", ref("CycleView")),
      400: badRequest(),
    },
  },
  {
    method: "get",
    path: "/api/positions/cycles/{cycleId}",
    tag: "Positions",
    summary: "Read one Wheel cycle.",
    description: "The cycle as `ListCycles` shows it.",
    operationId: "GetCycle",
    parameters: [pathId("cycleId")],
    responses: {
      200: ok("OK", "application/json", ref("CycleView")),
      404: notFound(),
    },
  },
  {
    method: "post",
    path: "/api/positions/cycles/{cycleId}/legs",
    tag: "Positions",
    summary: "Record a leg of a cycle.",
    description:
      "Records a trade already made at the broker; nothing is sent to the broker (D-8). The leg may fill before legs already recorded. A leg that cannot follow the ones before it, such as a covered call with no shares held, is refused on `kind`; a leg it would make illegal later in the cycle is named under `legs` (FR-8).",
    operationId: "RecordLeg",
    parameters: [pathId("cycleId")],
    body: { schema: ref("LegRequest"), required: true },
    responses: {
      201: ok("Created", "application/json", ref("CycleView")),
      400: badRequest(),
      404: notFound(),
    },
  },
  {
    method: "put",
    path: "/api/positions/cycles/{cycleId}/legs/{legId}",
    tag: "Positions",
    summary: "Correct a recorded leg.",
    description:
      "Replaces every term of the leg, its kind included; the whole cycle must still be legal, and is refused as `RecordLeg` describes otherwise. The leg's terms before the edit are kept and listed by `ListLegRevisions`; a void leg is restored before it is edited.",
    operationId: "EditLeg",
    parameters: [pathId("cycleId"), pathId("legId")],
    body: { schema: ref("LegRequest"), required: true },
    responses: {
      200: ok("OK", "application/json", ref("CycleView")),
      400: badRequest(),
      404: notFound(),
    },
  },
  {
    method: "post",
    path: "/api/positions/cycles/{cycleId}/legs/{legId}/void",
    tag: "Positions",
    summary: "Mark a leg recorded by mistake void.",
    description:
      "Nothing is deleted: the leg stays on record and listed with `voidedAt`, and the cycle's state and money are worked out without it. Refused under `legs` when a later leg needs it or it is the cycle's only leg. `reason` is optional. Voiding a void leg changes nothing.",
    operationId: "VoidLeg",
    parameters: [pathId("cycleId"), pathId("legId")],
    body: { schema: nullableRef("VoidRequest"), required: false },
    responses: {
      200: ok("OK", "application/json", ref("CycleView")),
      400: badRequest(),
      404: notFound(),
    },
  },
  {
    method: "post",
    path: "/api/positions/cycles/{cycleId}/legs/{legId}/restore",
    tag: "Positions",
    summary: "Count a void leg again.",
    description:
      "The whole cycle must still be legal with the leg back, and is refused as `RecordLeg` describes otherwise. Restoring a leg that counts changes nothing.",
    operationId: "RestoreLeg",
    parameters: [pathId("cycleId"), pathId("legId")],
    responses: {
      200: ok("OK", "application/json", ref("CycleView")),
      400: badRequest(),
      404: notFound(),
    },
  },
  {
    method: "get",
    path: "/api/positions/cycles/{cycleId}/legs/{legId}/revisions",
    tag: "Positions",
    summary: "A leg's terms before each change made to it.",
    description: "Oldest first: one entry for each edit, void and restore, holding the leg's terms just before it.",
    operationId: "ListLegRevisions",
    parameters: [pathId("cycleId"), pathId("legId")],
    responses: {
      200: ok("OK", "application/json", arrayOf(ref("LegRevisionView"))),
      404: notFound(),
    },
  },
  {
    method: "post",
    path: "/api/positions/cycles/{cycleId}/void",
    tag: "Positions",
    summary: "Mark a cycle recorded by mistake void.",
    description:
      "Nothing is deleted: the cycle and its legs stay on record, it is listed only under `state=void`, counts towards no outcome and takes no leg until it is restored. `reason` is optional. Each void is kept and listed by `ListCycleRevisions`; voiding a void cycle changes nothing and keeps nothing.",
    operationId: "VoidCycle",
    parameters: [pathId("cycleId")],
    body: { schema: nullableRef("VoidRequest"), required: false },
    responses: {
      200: ok("OK", "application/json", ref("CycleView")),
      400: badRequest(),
      404: notFound(),
    },
  },
  {
    method: "post",
    path: "/api/positions/cycles/{cycleId}/restore",
    tag: "Positions",
    summary: "Count a void cycle again.",
    description:
      "Each restore is kept and listed by `ListCycleRevisions`, with the reason the void carried; restoring a cycle that counts changes nothing and keeps nothing.",
    operationId: "RestoreCycle",
    parameters: [pathId("cycleId")],
    responses: {
      200: ok("OK", "application/json", ref("CycleView")),
      404: notFound(),
    },
  },
  {
    method: "get",
    path: "/api/positions/cycles/{cycleId}/revisions",
    tag: "Positions",
    summary: "Each void and restore of a cycle.",
    description: "Oldest first: when the cycle was voided or restored, and the void's reason.",
    operationId: "ListCycleRevisions",
    parameters: [pathId("cycleId")],
    responses: {
      200: ok("OK", "application/json", arrayOf(ref("CycleRevisionView"))),
      404: notFound(),
    },
  },
  {
    method: "put",
    path: "/api/positions/cycles/{cycleId}/scan-candidate",
    tag: "Positions",
    summary: "Link a cycle to the scan candidate it was opened from.",
    description:
      "Lets History compare the projected return with the realized one (FR-10). The candidate must be for the cycle's ticker; `scanCandidateId` null unlinks it.",
    operationId: "LinkScanCandidate",
    parameters: [pathId("cycleId")],
    body: { schema: ref("ScanLinkRequest"), required: true },
    responses: {
      200: ok("OK", "application/json", ref("CycleView")),
      400: badRequest(),
      404: notFound(),
    },
  },
  {
    method: "get",
    path: "/api/rules",
    tag: "Rules",
    summary: "List the saved rule sets.",
    description:
      "Every saved rule set by name, with its entry rules and its four cutoffs (FR-11). The default rule set is saved when a cycle first opens without naming one.",
    operationId: "ListRuleSets",
    responses: {
      200: ok("OK", "application/json", arrayOf(ref("RuleSetView"))),
    },
  },
  {
    method: "get",
    path: "/api/history",
    tag: "History",
    summary: "Read how accurate the dashboard's figures have been.",
    description:
      "Per ticker (`ticker`) or overall, over New York dates `from` to `to` (inclusive, `yyyy-MM-dd`): projected against realized annualized return for each closed cycle linked to its scan candidate, with the premium, collateral and DTE the projection came from; the assignment rate by delta at entry, in buckets of 0.05; every scanned put followed to expiry (expired worthless, assigned, or a price cutoff first), counted once however many scans showed it; and how often each cutoff fired with the underlying's median change over the following trading days. Every figure carries its sample size and is flagged `thin` under 20 (FR-20). A put is followed once its path has been read, some weeks after expiry; until then it counts as not yet followed.",
    operationId: "GetHistory",
    parameters: [query("ticker", text()), query("from", date()), query("to", date())],
    responses: {
      200: ok("OK", "application/json", ref("HistoryView")),
      400: badRequest(),
    },
  },
  {
    method: "post",
    path: "/api/backtest/runs",
    tag: "Backtest",
    summary: "Start a backtest.",
    description:
      "Replays the Wheel under a saved rule set (the default when `ruleSetId` is left out) over 1 to 10 tickers from `from` to `to`, at most 1,096 days and no later than today, within `startingCash`. Fills sell at mid − `spreadFraction` of the spread and buy at mid + the same (0.25 when left out), plus `commissionPerContract` (0 when left out) (D-12). A field it breaks is refused under its name, and a body that is not such JSON, or is over 16 KiB, under `body`. The run loads the history it needs, from the cache where it can, then simulates in the background: the answer is the stored run, `running`, with its progress, and `Location` names the route to follow it at. A backtest already running is 409.",
    operationId: "StartBacktest",
    body: { schema: ref("BacktestRequest"), required: true },
    responses: {
      202: ok("Accepted", "application/json", ref("BacktestRunView")),
      400: badRequest(),
      409: conflict(),
    },
  },
  {
    method: "get",
    path: "/api/backtest/runs",
    tag: "Backtest",
    summary: "List the stored backtests, newest first.",
    description:
      "Each run's inputs, its status and, once complete, its statistics with their sample sizes, without its cycles or equity curve. `limit` is 1 to 100, 20 when left out.",
    operationId: "ListBacktests",
    parameters: [query("limit", int32())],
    responses: {
      200: ok("OK", "application/json", arrayOf(ref("BacktestRunSummary"))),
      400: badRequest(),
    },
  },
  {
    method: "get",
    path: "/api/backtest/runs/{runId}",
    tag: "Backtest",
    summary: "Read one backtest, running or not.",
    description:
      "Everything it was run on (the rule set as it stood, the fill model, the data settings and the range it had data for) and every assumption it applied, its progress while it runs, and once complete its statistics, each cycle with its legs, and the equity curve (FR-14). `thinBelow` is the sample size under which a statistic is thin (FR-20). 404 when none has that id.",
    operationId: "GetBacktest",
    parameters: [pathId("runId")],
    responses: {
      200: ok("OK", "application/json", ref("BacktestRunView")),
      404: notFound(),
    },
  },
  {
    method: "post",
    path: "/api/backtest/runs/{runId}/cancel",
    tag: "Backtest",
    summary: "Cancel the running backtest.",
    description:
      "Asks the run to stop; it is stored as cancelled, with no partial result, once it does, unless a failure the cancel did not cause surfaces first, which is stored as failed with its reason. The answer is the run as it stands. 404 when none has that id, 409 when it is not running, and 409 once it has started storing how it ended (its final save, a provider failure or an unexpected error): the run then ends as stored, complete or failed, and the problem's detail begins `Conflict: that backtest is already finishing`.",
    operationId: "CancelBacktest",
    parameters: [pathId("runId")],
    responses: {
      202: ok("Accepted", "application/json", ref("BacktestRunView")),
      404: notFound(),
      409: conflict(),
    },
  },
];

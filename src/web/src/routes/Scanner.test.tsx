import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import { setApiKey } from "../api/client.ts";
import type { ScanRun } from "../api/scanner.ts";
import { candidate, candidates, ruleSets, run, schedule } from "../test/scans.ts";
import { server } from "../test/server.ts";
import { Scanner, ScannerError, ScannerLoading } from "./Scanner.tsx";
import { scannerAction, scannerLoader } from "./scannerData.ts";

const KEY = "synthetic-test-key-0123456789abcdef0123";

function renderScanner() {
  const Stub = createRoutesStub([
    {
      path: "/scanner",
      Component: Scanner,
      loader: scannerLoader,
      action: scannerAction,
      ErrorBoundary: ScannerError,
      HydrateFallback: ScannerLoading,
    },
  ]);
  return render(<Stub initialEntries={["/scanner"]} />);
}

/** Serves the Scanner's reads; `latest` null answers 404, as the API does before the first scan ends. */
function serveScanner(latest: ScanRun | null, options: { rules?: "forbidden"; running?: boolean } = {}) {
  let current = latest;
  let running = options.running ?? false;
  server.use(
    http.get("/api/scanner/runs/latest", () =>
      current === null
        ? HttpResponse.json({ title: "NotFound", detail: "NotFound: no scan has ended yet." }, { status: 404 })
        : HttpResponse.json(current),
    ),
    http.get("/api/scanner/schedule", () => HttpResponse.json({ ...schedule, running })),
    http.get("/api/rules/", () =>
      options.rules === "forbidden"
        ? HttpResponse.json({ title: "Forbidden" }, { status: 403 })
        : HttpResponse.json(ruleSets),
    ),
  );
  return {
    setLatest: (next: ScanRun) => (current = next),
    setRunning: (next: boolean) => (running = next),
  };
}

function rowOf(ticker: string) {
  return screen.getByRole("row", { name: new RegExp(`^${ticker}\\b`) });
}

function tickerOrder() {
  return within(screen.getByRole("table"))
    .getAllByRole("rowheader")
    .map((cell) => cell.textContent);
}

beforeEach(() => localStorage.clear());

describe("Scanner", () => {
  it("should ask for the API key when the API answers 401", async () => {
    server.use(
      http.get("/api/scanner/runs/latest", () => new HttpResponse(null, { status: 401 })),
      http.get("/api/scanner/schedule", () => new HttpResponse(null, { status: 401 })),
      http.get("/api/rules/", () => new HttpResponse(null, { status: 401 })),
    );
    renderScanner();

    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
  });

  it("should show every column and both sparklines for each ticker when the scan lists candidates", async () => {
    setApiKey(KEY);
    serveScanner(run());
    renderScanner();

    expect(await screen.findByRole("heading", { name: "Tickers whose put $25,000.00 can secure" })).toBeInTheDocument();
    const row = rowOf("GLBX");
    for (const text of ["112.40", "105.00", "2027-01-15", "38", "-0.27", "2.35", "10,500", "21.5%", "860", "4.3"]) {
      expect(within(row).getByText(text)).toBeInTheDocument();
    }
    expect(
      within(row).getByRole("img", { name: "GLBX: 90 daily closes, 101.50 on 2026-08-01 to 112.40 on 2026-10-29" }),
    ).toBeInTheDocument();
    // FR-7: the put's option volume, open interest and spread %, each its own line.
    const volume = within(row).getByRole("img", { name: "GLBX put: daily volume over 3 days, last 140 contracts" });
    const openInterest = within(row).getByRole("img", {
      name: "GLBX put: open interest over 3 days, last 860 contracts",
    });
    const spread = within(row).getByRole("img", { name: "GLBX put: spread over 3 days, last 4.3% of mid" });
    // A day with no value breaks the line rather than drawing it at zero (FR-17).
    for (const line of [volume, openInterest, spread]) {
      expect(line.querySelector("path")?.getAttribute("d")?.match(/M/g)).toHaveLength(2);
    }
    expect(screen.getByText(/3 tickers listed/)).toBeInTheDocument();
  });

  it("should show the inputs of the annualized return when it is hovered", async () => {
    setApiKey(KEY);
    serveScanner(run());
    const user = userEvent.setup();
    renderScanner();

    await user.hover(
      within(await screen.findByRole("row", { name: /^GLBX\b/ })).getByRole("button", { name: "21.5%" }),
    );

    const inputs = screen.getByRole("tooltip");
    expect(inputs).toHaveTextContent("GLBX · annualized return 21.5%");
    expect(inputs).toHaveTextContent("Premium credit2.35 × 100 = $235.00, at the bid-ask mid");
    expect(inputs).toHaveTextContent("Collateral100 × 105.00 = $10,500.00");
    expect(inputs).toHaveTextContent("Formula235.00 ÷ 10,500.00 × 365 ÷ 38");
    expect(inputs).toHaveTextContent("Feesnot taken off: the return is before fees");
    expect(inputs).toHaveTextContent("Default: DTE 30–45, Δ 0.20–0.30, OI ≥ 100, spread ≤ 10% of mid");
    expect(inputs).toHaveTextContent("DataDELAYED, 2026-12-08 10:15 ET");

    await user.unhover(within(rowOf("GLBX")).getByRole("button", { name: "21.5%" }));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("should show the collateral's inputs when it is focused", async () => {
    setApiKey(KEY);
    serveScanner(run());
    renderScanner();

    within(await screen.findByRole("row", { name: /^ACME\b/ }))
      .getByRole("button", { name: "4,500" })
      .focus();

    expect(await screen.findByRole("tooltip")).toHaveTextContent("Collateral100 × 45.00 = $4,500.00");
  });

  it("should hide a figure's inputs when Escape is pressed on it", async () => {
    setApiKey(KEY);
    serveScanner(run());
    const user = userEvent.setup();
    renderScanner();

    within(await screen.findByRole("row", { name: /^ACME\b/ }))
      .getByRole("button", { name: "4,500" })
      .focus();
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("should word nothing as a recommendation when the scan is shown", async () => {
    setApiKey(KEY);
    serveScanner(run());
    renderScanner();

    const main = await screen.findByRole("main");
    await screen.findByRole("table");
    expect(main.textContent).not.toMatch(/\b(buy|sell|recommend\w*|should|best|opportunit\w*)\b/i);
  });

  it("should show the DELAYED badge with its time when the data the scan read was not live", async () => {
    setApiKey(KEY);
    serveScanner(run());
    renderScanner();

    const badge = await screen.findByText("DELAYED");
    expect(badge.closest("p")).toHaveTextContent("DELAYED market data as of 2026-12-08 10:15 ET");
  });

  // The maintainer's ruling of 2026-12-01: delayed share quotes badge the tab though every option was live.
  it("should show the DELAYED badge when the share quotes were delayed though every option was live", async () => {
    setApiKey(KEY);
    serveScanner(
      run({ freshness: "delayed", candidates: candidates.map((c) => ({ ...c, freshness: "live" as const })) }),
    );
    renderScanner();

    const badge = await screen.findByText("DELAYED");
    expect(badge.closest("p")).toHaveTextContent("DELAYED market data as of 2026-12-08 10:15 ET");
  });

  // The maintainer's ruling of 2026-12-01: the badge's time is the oldest quote's.
  it("should show the oldest option's time when a scan stored without its own freshness was quoted at different times", async () => {
    setApiKey(KEY);
    const times = ["2026-12-08T15:05:00Z", "2026-12-08T15:25:00Z", "2026-12-08T15:10:00Z"];
    serveScanner(
      run({
        freshness: null,
        quotedAt: null,
        candidates: candidates.map((c, i) => ({ ...c, quotedAt: times[i] ?? c.quotedAt })),
      }),
    );
    renderScanner();

    const badge = await screen.findByText("DELAYED");
    expect(badge.closest("p")).toHaveTextContent("DELAYED options as of 2026-12-08 10:05 ET");
  });

  it("should show the SIMULATED badge when the values come from the synthetic market", async () => {
    setApiKey(KEY);
    serveScanner(
      run({ freshness: "simulated", candidates: candidates.map((c) => ({ ...c, freshness: "simulated" as const })) }),
    );
    renderScanner();

    expect(await screen.findByText("SIMULATED")).toBeInTheDocument();
    expect(screen.queryByText("DELAYED")).not.toBeInTheDocument();
  });

  it("should show no badge when every value is live", async () => {
    setApiKey(KEY);
    serveScanner(run({ freshness: "live", candidates: candidates.map((c) => ({ ...c, freshness: "live" as const })) }));
    renderScanner();

    await screen.findByRole("table");
    expect(screen.queryByText(/^(DELAYED|SIMULATED|LIVE)$/)).not.toBeInTheDocument();
  });

  // The maintainer's ruling of 2026-12-01: a pass a rate limit split over several scans shows as one list.
  it("should say the list joins the scans it was merged from when a scan resumed one cut short", async () => {
    setApiKey(KEY);
    serveScanner(
      run({
        startTicker: "STRK",
        slices: [
          {
            runId: 41,
            startedAt: "2026-12-08T15:30:00Z",
            status: "complete",
            startTicker: "STRK",
            nextTicker: "ACME",
            tickersRead: 300,
          },
          {
            runId: 40,
            startedAt: "2026-12-08T14:30:00Z",
            status: "partial",
            startTicker: null,
            nextTicker: "STRK",
            tickersRead: 230,
          },
        ],
      }),
    );
    renderScanner();

    expect(await screen.findByText(/One list from 2 scans/)).toHaveTextContent(
      "One list from 2 scans: each resumed the A to Z list where the one before it stopped short, the first at " +
        "2026-12-08 09:30 ET. Each ticker is from the newest scan that read it.",
    );
  });

  it("should say nothing of merged scans when the scan read its list on its own", async () => {
    setApiKey(KEY);
    serveScanner(run());
    renderScanner();

    await screen.findByRole("table");
    expect(screen.queryByText(/One list from/)).not.toBeInTheDocument();
  });

  it("should say the scan was partial with how much it read and why when it stopped short", async () => {
    setApiKey(KEY);
    serveScanner(
      run({
        status: "partial",
        tickersRead: 412,
        stopReason: "the provider's rate limit stopped the rest after 2 retries.",
      }),
    );
    renderScanner();

    expect(await screen.findByRole("status")).toHaveTextContent(
      "PARTIAL 412 of 530 symbols read: the provider's rate limit stopped the rest after 2 retries.",
    );
  });

  it("should say the scan was cancelled with how much it read when it was stopped", async () => {
    setApiKey(KEY);
    serveScanner(
      run({ status: "cancelled", tickersRead: 120, stopReason: "The scan was stopped after 120 of 530 tickers." }),
    );
    renderScanner();

    expect(await screen.findByRole("status")).toHaveTextContent(
      "CANCELLED 120 of 530 symbols read: The scan was stopped after 120 of 530 tickers.",
    );
  });

  it("should read a scheduled scan again until it ends, and keep what is being typed when it does", async () => {
    setApiKey(KEY);
    const { setLatest, setRunning } = serveScanner(run(), { running: true });
    const user = userEvent.setup();
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });
    await user.clear(within(form).getByLabelText("Available cash"));
    await user.type(within(form).getByLabelText("Available cash"), "7777");

    setLatest(run({ id: 43, trigger: "scheduled", startedAt: "2026-12-08T15:45:00Z" }));
    setRunning(false);

    expect(
      await screen.findByText(/Scan of 2026-12-08 10:45 ET \(scheduled\)/, {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("A scan is running; the newest one that has ended is shown.")).not.toBeInTheDocument();
    expect(within(form).getByLabelText("Available cash")).toHaveValue(7777);
  });

  it("should say a scan is running when the schedule has one under way", async () => {
    setApiKey(KEY);
    serveScanner(run());
    server.use(http.get("/api/scanner/schedule", () => HttpResponse.json({ ...schedule, running: true })));
    renderScanner();

    expect(await screen.findByText("A scan is running; the newest one that has ended is shown.")).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
  });

  it("should sort by the column pressed and reverse on a second press", async () => {
    setApiKey(KEY);
    serveScanner(run());
    const user = userEvent.setup();
    renderScanner();
    await screen.findByRole("table");
    expect(tickerOrder()).toEqual(["GLBX", "ACME", "INIT"]);

    await user.click(screen.getByRole("button", { name: "Ticker" }));
    expect(tickerOrder()).toEqual(["ACME", "GLBX", "INIT"]);
    expect(screen.getByRole("columnheader", { name: "Ticker" })).toHaveAttribute("aria-sort", "ascending");

    await user.click(screen.getByRole("button", { name: "Ticker" }));
    expect(tickerOrder()).toEqual(["INIT", "GLBX", "ACME"]);
    expect(screen.getByRole("columnheader", { name: "Ticker" })).toHaveAttribute("aria-sort", "descending");

    await user.click(screen.getByRole("button", { name: "Open interest" }));
    expect(tickerOrder()).toEqual(["INIT", "ACME", "GLBX"]);
    expect(screen.getByRole("columnheader", { name: "Ticker" })).not.toHaveAttribute("aria-sort");

    await user.click(screen.getByRole("button", { name: "Spread %" }));
    expect(tickerOrder()).toEqual(["INIT", "ACME", "GLBX"]);
    await user.click(screen.getByRole("button", { name: "Spread %" }));
    expect(tickerOrder()).toEqual(["GLBX", "ACME", "INIT"]);
  });

  it("should sort a ticker with no open interest last, whichever way open interest is sorted", async () => {
    setApiKey(KEY);
    serveScanner(run({ candidates: [...candidates, candidate(4, { underlying: "NOOI", openInterest: null })] }));
    const user = userEvent.setup();
    renderScanner();
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: "Open interest" }));

    expect(tickerOrder()).toEqual(["INIT", "ACME", "GLBX", "NOOI"]);
    expect(within(rowOf("NOOI")).getByText("—")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open interest" }));
    expect(tickerOrder()).toEqual(["GLBX", "ACME", "INIT", "NOOI"]);
  });

  it("should sort a ticker with no delta after every real delta, whichever way delta is sorted", async () => {
    setApiKey(KEY);
    serveScanner(run({ candidates: [...candidates, candidate(4, { underlying: "NODL", delta: null })] }));
    const user = userEvent.setup();
    renderScanner();
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: "Delta" }));
    expect(tickerOrder().at(-1)).toBe("NODL");
    await user.click(screen.getByRole("button", { name: "Delta" }));
    expect(tickerOrder().at(-1)).toBe("NODL");
    expect(within(rowOf("NODL")).getByText("—")).toBeInTheDocument();
  });

  it("should sort delta by its size, not its sign, largest first and then smallest first", async () => {
    setApiKey(KEY);
    serveScanner(run());
    const user = userEvent.setup();
    renderScanner();
    await screen.findByRole("table");

    // GLBX −0.27, ACME −0.24, INIT −0.22: by the signed value the order would be the other way round.
    await user.click(screen.getByRole("button", { name: "Delta" }));
    expect(tickerOrder()).toEqual(["GLBX", "ACME", "INIT"]);
    await user.click(screen.getByRole("button", { name: "Delta" }));
    expect(tickerOrder()).toEqual(["INIT", "ACME", "GLBX"]);
  });

  it("should say no ticker fits the cash when the scan listed none", async () => {
    setApiKey(KEY);
    serveScanner(run({ candidates: [] }));
    renderScanner();

    expect(await screen.findByText("No ticker fits $25,000.00 under these rules")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("should show the badge from the run's own data when the scan listed no candidates", async () => {
    setApiKey(KEY);
    serveScanner(run({ candidates: [], freshness: "simulated", quotedAt: "2026-12-08T15:20:00Z" }));
    renderScanner();

    const badge = await screen.findByText("SIMULATED");
    expect(badge.closest("p")).toHaveTextContent("SIMULATED market data as of 2026-12-08 10:20 ET");
  });

  it("should show no badge when the scan listed no candidates and its data was live", async () => {
    setApiKey(KEY);
    serveScanner(run({ candidates: [], freshness: "live" }));
    renderScanner();

    await screen.findByText("No ticker fits $25,000.00 under these rules");
    expect(screen.queryByText(/^(DELAYED|SIMULATED|LIVE)$/)).not.toBeInTheDocument();
  });

  it("should show no badge when the scan read no data", async () => {
    setApiKey(KEY);
    serveScanner(run({ status: "failed", candidates: [], freshness: null, quotedAt: null, stopReason: "Down." }));
    renderScanner();

    await screen.findByRole("alert");
    expect(screen.queryByText(/^(DELAYED|SIMULATED|LIVE)$/)).not.toBeInTheDocument();
  });

  it("should say no scan has run when the API has none yet", async () => {
    setApiKey(KEY);
    serveScanner(null);
    renderScanner();

    expect(await screen.findByText("No scan has run yet")).toBeInTheDocument();
  });

  it("should say the scan failed and why when the newest one failed", async () => {
    setApiKey(KEY);
    serveScanner(run({ status: "failed", candidates: [], stopReason: "The provider refused the universe." }));
    renderScanner();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The scan of 2026-12-08 10:30 ET failed");
    expect(alert).toHaveTextContent("The provider refused the universe.");
  });

  it("should show the error state and no older scan when the API does not answer", async () => {
    setApiKey(KEY);
    serveScanner(run());
    server.use(http.get("/api/scanner/runs/latest", () => HttpResponse.json({}, { status: 503 })));
    renderScanner();

    const alert = await screen.findByRole("alert", {}, { timeout: 3000 });
    expect(alert).toHaveTextContent("The scan couldn't be loaded");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("should send the ScanFilter document the form describes and show the scan when it ends", async () => {
    setApiKey(KEY);
    const { setLatest } = serveScanner(null);
    const posted: unknown[] = [];
    const ended = run({
      id: 42,
      filter: { version: 1, cash: 10000, maxSharePrice: 100, ruleSetId: 2, entry: { minDelta: 0.25 } },
    });
    server.use(
      http.post("/api/scanner/runs", async ({ request }) => {
        posted.push(await request.json());
        return HttpResponse.json({ ...ended, status: "running", completedAt: null, candidates: [] }, { status: 202 });
      }),
      http.get("/api/scanner/runs/42", () => {
        setLatest(ended);
        return HttpResponse.json(ended);
      }),
    );
    const user = userEvent.setup();
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });

    await user.type(within(form).getByLabelText("Available cash"), "10000");
    await user.type(within(form).getByLabelText("Share price max"), "100");
    await user.selectOptions(within(form).getByLabelText("Rule set"), "Short dated");
    expect(within(form).getByLabelText("Put delta min")).toHaveAttribute("placeholder", "0.15");
    await user.type(within(form).getByLabelText("Put delta min"), "0.25");
    await user.click(within(form).getByRole("button", { name: "Scan" }));

    expect(await screen.findByRole("heading", { name: "Tickers whose put $10,000.00 can secure" })).toBeInTheDocument();
    expect(posted).toEqual([{ version: 1, cash: 10000, maxSharePrice: 100, ruleSetId: 2, entry: { minDelta: 0.25 } }]);
    expect(JSON.parse(localStorage.getItem("wheel-strategy-dashboard.scanner.filter.v1") ?? "null")).toEqual(posted[0]);
  });

  it("should wait and read the scan again while it is still running, then keep the form as typed when one is refused", async () => {
    setApiKey(KEY);
    const { setLatest } = serveScanner(null);
    const ended = run({ id: 42, filter: { version: 1, cash: 10000 } });
    const reads: number[] = [];
    let refuse = false;
    server.use(
      http.post("/api/scanner/runs", () =>
        refuse
          ? HttpResponse.json(
              { title: "Validation", detail: "Validation: correct the fields named.", errors: { cash: ["Too much."] } },
              { status: 400 },
            )
          : HttpResponse.json({ ...ended, status: "running", completedAt: null, candidates: [] }, { status: 202 }),
      ),
      http.get("/api/scanner/runs/42", () => {
        reads.push(Date.now());
        if (reads.length < 2) {
          return HttpResponse.json({ ...ended, status: "running", completedAt: null, candidates: [] });
        }
        setLatest(ended);
        return HttpResponse.json(ended);
      }),
    );
    const user = userEvent.setup();
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });

    await user.type(within(form).getByLabelText("Available cash"), "10000");
    await user.click(within(form).getByRole("button", { name: "Scan" }));
    expect(
      await screen.findByRole("heading", { name: "Tickers whose put $10,000.00 can secure" }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(reads).toHaveLength(2);
    expect((reads[1] ?? 0) - (reads[0] ?? 0)).toBeGreaterThanOrEqual(1_900);

    refuse = true;
    const cash = screen.getByRole("form", { name: "Filter" }).querySelector<HTMLInputElement>("input[name=cash]");
    await user.clear(cash!);
    await user.type(cash!, "999999");
    await user.click(within(screen.getByRole("form", { name: "Filter" })).getByRole("button", { name: "Scan" }));

    await waitFor(() => expect(screen.getByLabelText("Available cash")).toHaveAttribute("aria-invalid", "true"));
    expect(screen.getByLabelText("Available cash")).toHaveValue(999999);
  });

  it("should restore the last filter used when the tab is loaded again", async () => {
    setApiKey(KEY);
    localStorage.setItem(
      "wheel-strategy-dashboard.scanner.filter.v1",
      JSON.stringify({ version: 1, cash: 12000, minSharePrice: 20, ruleSetId: 2, entry: { maxDaysToExpiry: 40 } }),
    );
    serveScanner(run());
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });

    expect(within(form).getByLabelText("Available cash")).toHaveValue(12000);
    expect(within(form).getByLabelText("Share price min")).toHaveValue(20);
    expect(within(form).getByLabelText("Share price max")).toHaveValue(null);
    expect(within(form).getByLabelText("Rule set")).toHaveValue("2");
    expect(within(form).getByLabelText("DTE max")).toHaveValue(40);
  });

  it("should fill the form from the newest scan when the saved filter is one the API would refuse", async () => {
    setApiKey(KEY);
    localStorage.setItem(
      "wheel-strategy-dashboard.scanner.filter.v1",
      JSON.stringify({ version: 1, cash: 12000, entry: { minDelta: 1.5 } }),
    );
    serveScanner(run());
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });

    expect(within(form).getByLabelText("Available cash")).toHaveValue(25000);
    expect(within(form).getByLabelText("Put delta min")).toHaveValue(null);
  });

  it("should fill the form from the newest scan when this browser has no saved filter", async () => {
    setApiKey(KEY);
    serveScanner(run());
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });

    expect(within(form).getByLabelText("Available cash")).toHaveValue(25000);
    expect(within(form).getByLabelText("Share price max")).toHaveValue(250);
    expect(within(form).getByLabelText("Rule set")).toHaveValue("1");
  });

  it("should offer the default rule set when the key cannot read the saved ones", async () => {
    setApiKey(KEY);
    serveScanner(null, { rules: "forbidden" });
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });

    expect(within(form).getByLabelText("Rule set")).toHaveValue("");
    expect(
      within(within(form).getByLabelText("Rule set"))
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Default"]);
    expect(within(form).getByLabelText("DTE min")).toHaveAttribute("placeholder", "30");
  });

  it("should clear the rules set for this scan when Reset to rule set is pressed", async () => {
    setApiKey(KEY);
    localStorage.setItem(
      "wheel-strategy-dashboard.scanner.filter.v1",
      JSON.stringify({ version: 1, cash: 12000, entry: { minDelta: 0.22, minOpenInterest: 300 } }),
    );
    serveScanner(run());
    const user = userEvent.setup();
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });
    expect(within(form).getByLabelText("Put delta min")).toHaveValue(0.22);

    await user.click(within(form).getByRole("button", { name: "Reset to rule set" }));

    expect(within(form).getByLabelText("Put delta min")).toHaveValue(null);
    expect(within(form).getByLabelText("Open interest min")).toHaveValue(null);
    expect(within(form).getByLabelText("Available cash")).toHaveValue(12000);
  });

  it("should show the API's validation error on the field it names when the filter is refused", async () => {
    setApiKey(KEY);
    serveScanner(run());
    server.use(
      http.post("/api/scanner/runs", () =>
        HttpResponse.json(
          {
            title: "Validation",
            detail: "Validation: correct the fields named and send it again.",
            errors: { "entry.minDelta": ["minDelta must be at most maxDelta."] },
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });

    await user.type(within(form).getByLabelText("Put delta min"), "0.5");
    await user.click(within(form).getByRole("button", { name: "Scan" }));

    const field = await within(form).findByLabelText("Put delta min");
    await waitFor(() => expect(field).toHaveAttribute("aria-invalid", "true"));
    expect(field).toHaveAccessibleDescription("minDelta must be at most maxDelta.");
    expect(localStorage.getItem("wheel-strategy-dashboard.scanner.filter.v1")).toBeNull();
  });

  it("should ask for the cash before sending when it is left blank", async () => {
    setApiKey(KEY);
    serveScanner(null);
    let sent = false;
    server.use(
      http.post("/api/scanner/runs", () => {
        sent = true;
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const user = userEvent.setup();
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });

    await user.click(within(form).getByRole("button", { name: "Scan" }));

    expect(await within(form).findByText("Enter the cash available to secure a put.")).toBeInTheDocument();
    expect(sent).toBe(false);
  });

  it("should say a scan is already running when the API refuses another", async () => {
    setApiKey(KEY);
    serveScanner(run());
    server.use(
      http.post("/api/scanner/runs", () =>
        HttpResponse.json(
          { title: "Conflict", detail: "Conflict: a scan is already running; start another once it ends." },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderScanner();
    const form = await screen.findByRole("form", { name: "Filter" });

    await user.click(within(form).getByRole("button", { name: "Scan" }));

    expect(await within(form).findByRole("alert")).toHaveTextContent("a scan is already running");
  });

  it("should ask for the key again when the API refuses it", async () => {
    setApiKey(KEY);
    server.use(
      http.get("/api/scanner/runs/latest", () => HttpResponse.json({ title: "Unauthorized" }, { status: 401 })),
      http.get("/api/scanner/schedule", () => HttpResponse.json({ title: "Unauthorized" }, { status: 401 })),
      http.get("/api/rules/", () => HttpResponse.json({ title: "Unauthorized" }, { status: 401 })),
    );
    renderScanner();

    expect(await screen.findByRole("alert")).toHaveTextContent("Unauthorized: enter a valid API key.");
    expect(screen.getByLabelText("API key")).toBeInTheDocument();
  });
});

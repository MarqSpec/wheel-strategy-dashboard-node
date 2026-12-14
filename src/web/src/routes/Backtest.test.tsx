import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { BacktestRunSummary, BacktestRunView } from "../api/backtest.ts";
import { hasApiKey, setApiKey } from "../api/client.ts";
import { backtestRun, backtestSummary, runningRun } from "../test/backtests.ts";
import { syntheticKey } from "../test/credentials.ts";
import { server } from "../test/server.ts";
import { Backtest, BacktestError, BacktestLoading, DISCLAIMER } from "./Backtest.tsx";
import { backtestAction, backtestLoader, readForm, utcToday } from "./backtestData.ts";
import { DISCLAIMER as HISTORY_DISCLAIMER } from "./History.tsx";

const KEY = syntheticKey("test", 20);

function renderBacktest(entry = "/backtest") {
  const Stub = createRoutesStub([
    {
      path: "/backtest",
      Component: Backtest,
      loader: backtestLoader,
      action: backtestAction,
      ErrorBoundary: BacktestError,
      HydrateFallback: BacktestLoading,
    },
  ]);
  return render(<Stub initialEntries={[entry]} />);
}

interface Served {
  runs?: () => BacktestRunSummary[];
  run?: (id: number) => BacktestRunView | Response;
  rules?: () => Response;
  start?: (body: unknown) => BacktestRunView | Response;
  cancel?: (id: number) => BacktestRunView | Response;
}

/** Serves the Backtest routes and the rule sets, and records what was posted. */
function serveBacktest(served: Served = {}) {
  const posted: { started: unknown[]; cancelled: number[]; read: number[] } = { started: [], cancelled: [], read: [] };
  server.use(
    http.get("/api/backtest/runs", () => HttpResponse.json(served.runs?.() ?? [backtestSummary()])),
    http.get("/api/backtest/runs/:id", ({ params }) => {
      const id = Number(params.id);
      posted.read.push(id);
      const run = served.run?.(id) ?? backtestRun({}, { id });
      return run instanceof Response ? run : HttpResponse.json(run);
    }),
    http.get("/api/rules/", () => served.rules?.() ?? HttpResponse.json([])),
    http.post("/api/backtest/runs", async ({ request }) => {
      const body: unknown = await request.json();
      posted.started.push(body);
      const run = served.start?.(body) ?? runningRun();
      return run instanceof Response ? run : HttpResponse.json(run, { status: 202 });
    }),
    http.post("/api/backtest/runs/:id/cancel", ({ params }) => {
      const id = Number(params.id);
      posted.cancelled.push(id);
      const run = served.cancel?.(id) ?? runningRun(id);
      return run instanceof Response ? run : HttpResponse.json(run, { status: 202 });
    }),
  );
  return posted;
}

function panel(name: string) {
  return screen.getByRole("region", { name: new RegExp(`^${name}`) });
}

async function fillForm(fields: Partial<Record<"tickers" | "from" | "to" | "cash" | "spread" | "commission", string>>) {
  const user = userEvent.setup();
  const setup = await screen.findByRole("region", { name: "Set up a run" });
  const type = async (label: string, value: string | undefined) => {
    if (value === undefined) {
      return;
    }
    const input = within(setup).getByLabelText(label);
    await user.clear(input);
    if (value !== "") {
      await user.type(input, value);
    }
  };
  await type("Tickers", fields.tickers);
  await type("From", fields.from);
  await type("To", fields.to);
  await type("Cash", fields.cash);
  await type("Fill from mid, % of spread", fields.spread);
  await type("Commission per contract, $", fields.commission);
  return { user, setup };
}

describe("Backtest", () => {
  it("should ask for the API key when the API answers 401", async () => {
    setApiKey(null);
    server.use(
      http.get("/api/backtest/runs", () => new HttpResponse(null, { status: 401 })),
      http.get("/api/rules/", () => new HttpResponse(null, { status: 401 })),
    );
    renderBacktest();

    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
  });

  it("should keep the key and show the error when the key lacks the permission", async () => {
    setApiKey(KEY);
    serveBacktest({ runs: () => [] });
    server.use(http.get("/api/backtest/runs", () => HttpResponse.json({ title: "Forbidden" }, { status: 403 })));
    renderBacktest();

    expect(await screen.findByRole("alert")).toHaveTextContent("this API key does not hold the permission");
    expect(screen.queryByLabelText("API key")).not.toBeInTheDocument();
    expect(hasApiKey()).toBe(true);
  });

  it("should ask for the key again and keep it when the API does not know it and still requires one", async () => {
    setApiKey(KEY);
    serveBacktest();
    server.use(http.get("/api/backtest/runs", () => HttpResponse.json({ title: "Unauthorized" }, { status: 401 })));
    renderBacktest();

    expect(await screen.findByRole("alert")).toHaveTextContent("Unauthorized: enter a valid API key.");
    expect(hasApiKey()).toBe(true);
  });

  it("should start the run with the D-12 fill defaults, 25% of the spread and no commission, when they are left as shown", async () => {
    setApiKey(KEY);
    const posted = serveBacktest({ runs: () => [] });
    renderBacktest();

    const { user, setup } = await fillForm({ tickers: "ACME", from: "2026-03-02", to: "2026-06-30", cash: "25000" });
    expect(within(setup).getByLabelText("Fill from mid, % of spread")).toHaveValue("25");
    expect(within(setup).getByLabelText("Commission per contract, $")).toHaveValue("0");
    await user.click(within(setup).getByRole("button", { name: "Run backtest" }));

    await waitFor(() =>
      expect(posted.started).toEqual([
        {
          tickers: ["ACME"],
          from: "2026-03-02",
          to: "2026-06-30",
          startingCash: 25000,
          spreadFraction: 0.25,
          commissionPerContract: 0,
        },
      ]),
    );
  });

  it("should name every field it can check, and send nothing, when the form is submitted empty", async () => {
    setApiKey(KEY);
    const posted = serveBacktest({ runs: () => [] });
    renderBacktest();

    const { user, setup } = await fillForm({ spread: "", commission: "" });
    await user.click(within(setup).getByRole("button", { name: "Run backtest" }));

    expect(await within(setup).findByText("Correct the fields named and run it again.")).toBeInTheDocument();
    expect(within(setup).getByLabelText("Tickers")).toHaveAccessibleDescription(
      "Enter 1 to 10 tickers, separated by commas.",
    );
    expect(within(setup).getByLabelText("From")).toHaveAccessibleDescription("Enter the first date.");
    expect(within(setup).getByLabelText("To")).toHaveAccessibleDescription("Enter the last date.");
    expect(within(setup).getByLabelText("Cash")).toHaveAccessibleDescription(
      "Enter cash above $0 and at most $100,000,000.",
    );
    expect(within(setup).getByLabelText("Fill from mid, % of spread")).toHaveAccessibleDescription(
      "Enter a percent from 0 to 50.",
    );
    expect(within(setup).getByLabelText("Commission per contract, $")).toHaveAccessibleDescription(
      "Enter a commission of $0 or more.",
    );
    expect(posted.started).toEqual([]);
  });

  it("should refuse an end before the start, and keep what was typed, before it asks the API", async () => {
    setApiKey(KEY);
    const posted = serveBacktest({ runs: () => [] });
    renderBacktest();

    const { user, setup } = await fillForm({ tickers: "acme", from: "2026-06-30", to: "2026-03-02", cash: "25000" });
    await user.click(within(setup).getByRole("button", { name: "Run backtest" }));

    expect(await within(setup).findByText("The end date must be on or after the start date.")).toBeInTheDocument();
    expect(within(setup).getByLabelText("Tickers")).toHaveValue("acme");
    expect(within(setup).getByLabelText("Cash")).toHaveValue("25000");
    expect(within(setup).getByLabelText("Tickers")).not.toHaveAttribute("aria-invalid");
    expect(posted.started).toEqual([]);
  });

  it("should show the API's refusal beside the field it names", async () => {
    setApiKey(KEY);
    serveBacktest({
      runs: () => [],
      start: () =>
        HttpResponse.json(
          { title: "Validation", errors: { tickers: ["Enter tickers such as SPY."] } },
          { status: 400 },
        ),
    });
    renderBacktest();

    const { user, setup } = await fillForm({ tickers: "ACME", from: "2026-03-02", to: "2026-06-30", cash: "25000" });
    await user.click(within(setup).getByRole("button", { name: "Run backtest" }));

    await waitFor(() =>
      expect(within(setup).getByLabelText("Tickers")).toHaveAccessibleDescription("Enter tickers such as SPY."),
    );
  });

  it("should start the run with the fill model as the API takes it, then show its progress and cancel it", async () => {
    setApiKey(KEY);
    let cancelled = false;
    const posted = serveBacktest({
      runs: () => (cancelled ? [] : [runningRun().summary]),
      run: (id) =>
        cancelled
          ? backtestRun(
              { progress: null, cycles: [], equity: [] },
              {
                id,
                status: "cancelled",
                stopReason: "Cancelled while loading the history.",
                statistics: null,
              },
            )
          : runningRun(id),
      cancel: (id) => {
        cancelled = true;
        return runningRun(id);
      },
    });
    server.use(http.get("/api/backtest/runs", () => HttpResponse.json([]), { once: true }));
    renderBacktest();

    const { user, setup } = await fillForm({
      tickers: "acme, glbx ACME",
      from: "2026-03-02",
      to: "2026-06-30",
      cash: "$25,000",
      spread: "30",
      commission: "0.50",
    });
    await user.click(within(setup).getByRole("button", { name: "Run backtest" }));

    const running = await screen.findByRole("region", { name: "Running" });
    expect(posted.started).toEqual([
      {
        tickers: ["ACME", "GLBX"],
        from: "2026-03-02",
        to: "2026-06-30",
        startingCash: 25000,
        spreadFraction: 0.3,
        commissionPerContract: 0.5,
      },
    ]);
    expect(within(running).getByText("Loading the history: 1 of 2 tickers")).toBeInTheDocument();
    expect(within(running).getByRole("progressbar", { name: "Tickers loaded" })).toHaveAttribute("value", "1");
    expect(within(setup).getByRole("button", { name: "Run backtest" })).toBeDisabled();

    await user.click(within(running).getByRole("button", { name: "Cancel run" }));

    expect(await screen.findByRole("heading", { name: "This run was cancelled" })).toBeInTheDocument();
    expect(screen.getByText(/Cancelled while loading the history\. It kept no partial result\./)).toBeInTheDocument();
    expect(posted.cancelled).toEqual([8]);
    expect(screen.queryByRole("region", { name: "Running" })).not.toBeInTheDocument();
  });

  it("should read the running backtest again until it completes, then show its results", async () => {
    setApiKey(KEY);
    let reads = 0;
    serveBacktest({
      runs: () => [runningRun(9).summary],
      run: (id) => (++reads < 2 ? runningRun(id) : backtestRun({}, { id })),
    });
    renderBacktest("/backtest?run=9");

    expect(await screen.findByRole("region", { name: "Running" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Results" }, { timeout: 4_000 })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Running" })).not.toBeInTheDocument();
  });

  it("should show a completed run's statistics with their sample sizes, its equity curve, cycles and assumptions", async () => {
    setApiKey(KEY);
    serveBacktest();
    renderBacktest();

    const results = await screen.findByRole("region", { name: "Results" });
    expect(
      within(results).getByText(/run of 2026-12-08 09:52 ET · Default · ACME, GLBX · 2026-03-02 to 2026-06-30/),
    ).toHaveTextContent("$25,000.00");
    const stats = within(results).getByText("Total return", { selector: "dt" }).closest("dl") as HTMLElement;
    const stat = (name: string) => within(stats).getByText(name, { selector: "dt" }).parentElement;
    expect(stat("Total return")?.textContent).toBe("Total return+5.8% n = 87 sessions");
    expect(stat("Annualized return")?.textContent).toBe("Annualized return+18.8% n = 87 sessions");
    expect(stat("Max drawdown")?.textContent).toBe("Max drawdown−1.5% n = 87 sessions");
    expect(stat("Ending equity")).toHaveTextContent("$26,459.66");
    expect(stat("Assignments")?.textContent).toBe("Assignments2 of 18 cycles THIN · called away 1");
    expect(stat("Cycles")?.textContent).toBe("Cyclesn = 18 THIN · closed n = 16 THIN");

    const curve = within(results).getByRole("img", {
      name: "Equity from $24,998.04 on 2026-03-02 to $26,459.66 on 2026-06-30; lowest $24,998.04, highest $26,459.66.",
    });
    // Higher equity is drawn higher: the lowest point sits on the bottom edge and the highest on the top.
    expect(curve.querySelector("path")).toHaveAttribute("d", "M0,120L300,80.4L600,0");
    expect(curve.querySelector("line.baseline")).toBeInTheDocument();
    expect(curve.querySelector("path.fill")).toBeInTheDocument();
    const chart = curve.parentElement as HTMLElement;
    expect(within(chart).getByText("$26,459.66")).toBeInTheDocument();
    expect(within(chart).getByText("$24,998.04")).toBeInTheDocument();

    const cycles = panel("Cycles");
    const rows = within(cycles).getAllByRole("row").slice(1);
    const cells = (row: HTMLElement) =>
      Array.from((row as HTMLTableRowElement).cells)
        .slice(0, 6)
        .map((c) => c.textContent);
    expect(rows.map(cells)).toEqual([
      ["ACME", "2026-03-02", "2026-03-10", "profit-take", "+$63.91", "+1.7%"],
      ["GLBX", "2026-03-02", "2026-05-15", "called away", "+$402.75", "+6.7%"],
      ["ACME", "2026-06-01", "—", "open at the end", "—", "—"],
    ]);
    expect(within(rows[1]).getByLabelText("4 trades of the GLBX cycle opened 2026-03-02")).toBeInTheDocument();
    expect(
      within(rows[0]).getByText(/2026-03-10 · Bought back · 38\.00 put expiring 2026-04-03 at 0\.38 \(profit-take\)/),
    ).toBeInTheDocument();

    const assumptions = panel("Assumptions this run applied");
    expect(within(assumptions).getAllByRole("listitem")).toHaveLength(4);
    expect(assumptions).toHaveTextContent("each bar's close is taken as mid, with a spread of 5% of mid applied.");
    expect(assumptions).toHaveTextContent("Data: daily bars 2026-03-02 to 2026-06-30, DELAYED.");
    expect(screen.getByText("bars to 2026-06-30").parentElement).toHaveTextContent("DELAYED bars to 2026-06-30");
  });

  it("should list the past runs and reopen one from its link", async () => {
    setApiKey(KEY);
    const posted = serveBacktest({
      runs: () => [
        backtestSummary(),
        backtestSummary({
          id: 6,
          startedAt: "2026-12-05T21:20:00Z",
          tickers: ["INIT"],
          statistics: { ...backtestSummary().statistics!, cycleCount: 9, closedCycleCount: 8, totalReturn: 0.041 },
        }),
        backtestSummary({
          id: 5,
          startedAt: "2026-12-05T20:58:00Z",
          tickers: ["STRK"],
          status: "cancelled",
          statistics: null,
        }),
      ],
      run: (id) => backtestRun({}, id === 6 ? { id, tickers: ["INIT"] } : { id }),
    });
    renderBacktest();

    const past = await screen.findByRole("region", { name: "Past runs" });
    const rows = within(past).getAllByRole("row").slice(1);
    expect(rows.map((row) => row.textContent)).toEqual([
      "2026-12-08 09:52 ETACME, GLBX2026-03-02 – 2026-06-30Default18 THIN+5.8%Shown",
      "2026-12-05 16:20 ETINIT2026-03-02 – 2026-06-30Default9 THIN+4.1%Reopen",
      "2026-12-05 15:58 ETSTRK2026-03-02 – 2026-06-30DefaultcancelledReopen",
    ]);
    expect(posted.read).toEqual([7]);

    await userEvent.setup().click(within(past).getByRole("link", { name: "Reopen the run of 2026-12-05 16:20 ET" }));

    expect(await screen.findByText(/run of .* · Default · INIT ·/)).toBeInTheDocument();
    expect(posted.read).toContain(6);
  });

  it("should say so when the address names a run that does not exist", async () => {
    setApiKey(KEY);
    serveBacktest({
      run: (id) =>
        id === 99
          ? HttpResponse.json({ title: "NotFound", detail: "NotFound: no backtest has that id." }, { status: 404 })
          : backtestRun(),
    });
    renderBacktest("/backtest?run=99");

    expect(await screen.findByRole("alert")).toHaveTextContent("No backtest has the id 99");
    expect(screen.queryByRole("region", { name: "Results" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Past runs" })).toBeInTheDocument();
  });

  it("should offer the default rule set alone when the key cannot read the saved ones, and the saved ones when it can", async () => {
    setApiKey(KEY);
    serveBacktest({ runs: () => [], rules: () => HttpResponse.json({ title: "Forbidden" }, { status: 403 }) });
    const { unmount } = renderBacktest();

    const choice = await screen.findByLabelText("Rule set");
    expect(
      within(choice)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Default"]);
    expect(screen.getByText("No backtest has been run yet. Set one up above.")).toBeInTheDocument();
    unmount();

    serveBacktest({
      runs: () => [],
      rules: () =>
        HttpResponse.json([
          { id: 1, name: "Default", rules: { entry: entryRules() } },
          { id: 4, name: "Tight", rules: { entry: entryRules() } },
        ]),
      start: () => runningRun(),
    });
    renderBacktest();
    const saved = await screen.findByLabelText("Rule set");
    expect(
      within(saved)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Default", "Tight"]);
    expect(saved).toHaveValue("1");
  });

  it("should say why the run did not start when another is running", async () => {
    setApiKey(KEY);
    serveBacktest({
      runs: () => [],
      start: () =>
        HttpResponse.json(
          { title: "Conflict", detail: "Conflict: a backtest is already running; start another once it ends." },
          { status: 409 },
        ),
    });
    renderBacktest();

    const { user, setup } = await fillForm({ tickers: "ACME", from: "2026-03-02", to: "2026-06-30", cash: "25000" });
    await user.click(within(setup).getByRole("button", { name: "Run backtest" }));

    expect(await within(setup).findByRole("alert")).toHaveTextContent("a backtest is already running");
  });

  it("should show the error state with the API's reason when the runs cannot be read", async () => {
    setApiKey(KEY);
    serveBacktest();
    server.use(http.get("/api/backtest/runs", () => HttpResponse.json({}, { status: 500 })));
    renderBacktest();

    const alert = await screen.findByRole("alert", {}, { timeout: 4_000 });
    expect(alert).toHaveTextContent("The backtests couldn't be loaded");
    expect(alert).toHaveTextContent("Transient: the API failed; try again.");
  });

  it("should show what each cycle's return was computed from when it is hovered", async () => {
    setApiKey(KEY);
    serveBacktest();
    const user = userEvent.setup();
    renderBacktest();

    await screen.findByRole("region", { name: "Results" });
    const glbx = within(panel("Cycles")).getAllByRole("row")[2];
    await user.hover(within(glbx).getByRole("button", { name: "+6.7%" }));

    const inputs = screen.getByRole("tooltip");
    expect(inputs).toHaveTextContent("GLBX · return +6.7%");
    expect(inputs).toHaveTextContent("Net premium+$310.40, premium received less buy-backs and commissions");
    expect(inputs).toHaveTextContent("Dividends$12.00");
    expect(inputs).toHaveTextContent("Shares+$80.35, the shares' gain or loss");
    expect(inputs).toHaveTextContent("Collateral$6,000.00, the most cash its puts secured at once");
    expect(inputs).toHaveTextContent("Formula402.75 ÷ 6,000.00");
  });

  // FR-19 and FR-20: the tab says what a figure is, never what to do, and calls no figure an edge, a grade or a
  // forecast, but for the one sentence that says none is. A trade's own name (a put sold, a call bought back) is what happened in the simulation, not advice.
  const ADVICE =
    /\b(edge\w*|grade\w*|forecast\w*|predict\w*|expect\w*|advi[cs]\w*|recommend\w*|should|best|opportunit\w*)\b/i;

  /** Every word the user can be shown: the text, and each title and accessible label. */
  function shownWords(root: HTMLElement): string {
    const attributes = [...root.querySelectorAll("[title], [aria-label]")].map(
      (element) => `${element.getAttribute("title") ?? ""} ${element.getAttribute("aria-label") ?? ""}`,
    );
    return [root.textContent ?? "", ...attributes].join(" ").replaceAll(DISCLAIMER, "");
  }

  it("should word nothing as an edge, a grade, a forecast or advice in a run, its hovers, a running run and the key state", async () => {
    server.use(
      http.get("/api/backtest/runs", () => new HttpResponse(null, { status: 401 })),
      http.get("/api/rules/", () => new HttpResponse(null, { status: 401 })),
    );
    const key = renderBacktest();
    await screen.findByLabelText("API key");
    expect(shownWords(key.container)).not.toMatch(ADVICE);
    key.unmount();

    setApiKey(KEY);
    serveBacktest();
    const user = userEvent.setup();
    const done = renderBacktest();
    await screen.findByRole("region", { name: "Results" });
    const seen = [shownWords(done.container)];
    for (const cell of within(panel("Cycles")).getAllByRole("button")) {
      await user.hover(cell);
      seen.push(shownWords(screen.getByRole("tooltip")));
      await user.unhover(cell);
    }
    expect(seen).toHaveLength(3);
    for (const words of seen) {
      expect(words).not.toMatch(ADVICE);
    }
    done.unmount();

    serveBacktest({
      runs: () => [backtestSummary({ id: 8, status: "running", statistics: null })],
      run: () => runningRun(),
    });
    const running = renderBacktest();
    await screen.findByRole("button", { name: "Cancel run" });
    expect(shownWords(running.container)).not.toMatch(ADVICE);
  });

  it("should mark every statistic whose sample is under the threshold as thin", async () => {
    setApiKey(KEY);
    const statistics = {
      endingEquity: 25103.2,
      totalReturn: 0.004128,
      annualizedReturn: null,
      maxDrawdown: 0.0021,
      assignmentCount: 1,
      calledAwayCount: 0,
      cycleCount: 3,
      closedCycleCount: 2,
      tradingDays: 5,
    };
    serveBacktest({
      runs: () => [backtestSummary({ statistics })],
      run: (id) => backtestRun({}, { id, statistics }),
    });
    renderBacktest();

    const results = await screen.findByRole("region", { name: "Results" });
    const stats = within(results).getByText("Total return", { selector: "dt" }).closest("dl") as HTMLElement;
    const stat = (name: string) => within(stats).getByText(name, { selector: "dt" }).parentElement?.textContent;
    expect(stat("Total return")).toBe("Total return+0.4% n = 5 sessions THIN");
    expect(stat("Annualized return")).toBe("Annualized return— n = 5 sessions THIN");
    expect(stat("Max drawdown")).toBe("Max drawdown−0.2% n = 5 sessions THIN");
    expect(stat("Assignments")).toBe("Assignments1 of 3 cycles THIN · called away 0");
    expect(stat("Cycles")).toBe("Cyclesn = 3 THIN · closed n = 2 THIN");
    // A run under a day long has no annualized return, and says why rather than showing a number.
    expect(within(stats).getByTitle("The data spans under a day, so there is no annualized return")).toHaveTextContent(
      "—",
    );
  });

  it("should not mark a sample of exactly the threshold as thin, in the results or the past runs", async () => {
    setApiKey(KEY);
    const statistics = { ...backtestSummary().statistics!, cycleCount: 20, closedCycleCount: 19, tradingDays: 20 };
    serveBacktest({
      runs: () => [backtestSummary({ statistics })],
      run: (id) => backtestRun({}, { id, statistics }),
    });
    renderBacktest();

    const results = await screen.findByRole("region", { name: "Results" });
    const stats = within(results).getByText("Total return", { selector: "dt" }).closest("dl") as HTMLElement;
    const stat = (name: string) => within(stats).getByText(name, { selector: "dt" }).parentElement?.textContent;
    expect(stat("Total return")).toBe("Total return+5.8% n = 20 sessions");
    expect(stat("Annualized return")).toBe("Annualized return+18.8% n = 20 sessions");
    expect(stat("Max drawdown")).toBe("Max drawdown−1.5% n = 20 sessions");
    expect(stat("Assignments")).toBe("Assignments2 of 20 cycles · called away 1");
    expect(stat("Cycles")).toBe("Cyclesn = 20 · closed n = 19 THIN");
    // The past runs show the cycle count, and mark it on that count.
    const past = within(panel("Past runs")).getAllByRole("row")[1];
    expect((past as HTMLTableRowElement).cells[4].textContent).toBe("20");
  });

  it("should say a cycle ended when its put expired", async () => {
    setApiKey(KEY);
    const run = backtestRun();
    const expired = {
      ...run.cycles[0],
      underlying: "INIT",
      closedOn: "2026-04-03",
      legs: [
        { ...run.cycles[0].legs[0], date: "2026-03-02" },
        { ...run.cycles[0].legs[0], date: "2026-04-03", kind: "expire" as const, pricePerShare: 0 },
      ],
    };
    serveBacktest({ run: (id) => backtestRun({ cycles: [expired] }, { id }) });
    renderBacktest();

    await screen.findByRole("region", { name: "Results" });
    const row = within(panel("Cycles")).getAllByRole("row")[1];
    expect((row as HTMLTableRowElement).cells[3].textContent).toBe("put expired");
  });

  it("should show the simulating step with the history all loaded", async () => {
    setApiKey(KEY);
    const simulating = (id: number) => ({
      ...runningRun(id),
      progress: { step: "simulating" as const, done: 1, total: 3 },
    });
    serveBacktest({ runs: () => [runningRun().summary], run: simulating });
    renderBacktest("/backtest?run=8");

    const running = await screen.findByRole("region", { name: "Running" });
    expect(within(running).getByText("Simulating the Wheel over 3 tickers")).toBeInTheDocument();
    expect(within(running).getByRole("progressbar", { name: "Tickers loaded" })).toHaveAttribute("value", "3");
  });

  it("should keep the tab and say why beside the form when the key may read backtests but not run them", async () => {
    setApiKey(KEY);
    serveBacktest({ start: () => HttpResponse.json({ title: "Forbidden" }, { status: 403 }) });
    renderBacktest();

    const { user, setup } = await fillForm({ tickers: "ACME", from: "2026-03-02", to: "2026-06-30", cash: "25000" });
    await user.click(within(setup).getByRole("button", { name: "Run backtest" }));

    expect(await within(setup).findByRole("alert")).toHaveTextContent(
      "Forbidden: this API key does not hold the permission this page needs.",
    );
    expect(within(setup).getByLabelText("Tickers")).toHaveValue("ACME");
    expect(screen.getByRole("region", { name: "Results" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Past runs" })).toBeInTheDocument();
    expect(hasApiKey()).toBe(true);
  });

  it("should keep the tab and say why beside the form when the key may not cancel the run", async () => {
    setApiKey(KEY);
    serveBacktest({
      runs: () => [runningRun().summary],
      run: (id) => runningRun(id),
      cancel: () => HttpResponse.json({ title: "Forbidden" }, { status: 403 }),
    });
    renderBacktest();

    const running = await screen.findByRole("region", { name: "Running" });
    await userEvent.setup().click(within(running).getByRole("button", { name: "Cancel run" }));

    expect(await within(panel("Set up a run")).findByRole("alert")).toHaveTextContent("Forbidden:");
    expect(screen.getByRole("region", { name: "Running" })).toBeInTheDocument();
  });

  it("should show the run as it ended when it ended before the cancel reached the API", async () => {
    setApiKey(KEY);
    let ended = false;
    const posted = serveBacktest({
      runs: () => [ended ? backtestSummary({ id: 8 }) : runningRun().summary],
      run: (id) => (ended ? backtestRun({}, { id }) : runningRun(id)),
      cancel: () => {
        ended = true;
        return HttpResponse.json(
          { title: "Conflict", detail: "Conflict: the backtest is not running." },
          { status: 409 },
        );
      },
    });
    renderBacktest();

    const running = await screen.findByRole("region", { name: "Running" });
    await userEvent.setup().click(within(running).getByRole("button", { name: "Cancel run" }));

    expect(await screen.findByRole("region", { name: "Results" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Running" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(posted.cancelled).toEqual([8]);
  });

  it("should say why beside the form, and show the run finish, when the cancel lands during its save", async () => {
    setApiKey(KEY);
    let saved = false;
    const detail =
      "Conflict: that backtest is already finishing, so it can no longer be cancelled; its outcome is being stored.";
    const posted = serveBacktest({
      runs: () => [saved ? backtestSummary({ id: 8 }) : runningRun().summary],
      run: (id) => (saved ? backtestRun({}, { id }) : runningRun(id)),
      cancel: () => {
        saved = true;
        return HttpResponse.json({ title: "Conflict", detail }, { status: 409 });
      },
    });
    renderBacktest();

    const running = await screen.findByRole("region", { name: "Running" });
    await userEvent.setup().click(within(running).getByRole("button", { name: "Cancel run" }));

    expect(await within(panel("Set up a run")).findByRole("alert")).toHaveTextContent(detail);
    expect(await screen.findByRole("region", { name: "Results" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Running" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "This run was cancelled" })).not.toBeInTheDocument();
    expect(posted.cancelled).toEqual([8]);
  });

  it("should say why beside the form, and show the run failed, when the cancel lands as it fails", async () => {
    setApiKey(KEY);
    let failed = false;
    const detail =
      "Conflict: that backtest is already finishing, so it can no longer be cancelled; its outcome is being stored.";
    const stopReason = "The provider could not be reached; the run stopped before it finished.";
    const ended = { id: 8, status: "failed" as const, stopReason, statistics: null };
    const posted = serveBacktest({
      runs: () => [failed ? backtestSummary(ended) : runningRun().summary],
      run: (id) => (failed ? backtestRun({}, { ...ended, id }) : runningRun(id)),
      cancel: () => {
        failed = true;
        return HttpResponse.json({ title: "Conflict", detail }, { status: 409 });
      },
    });
    renderBacktest();

    const running = await screen.findByRole("region", { name: "Running" });
    await userEvent.setup().click(within(running).getByRole("button", { name: "Cancel run" }));

    expect(await within(panel("Set up a run")).findByRole("alert")).toHaveTextContent(detail);
    expect(await screen.findByRole("heading", { name: "This run did not complete" })).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`${stopReason} It kept no partial result\\.`))).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Running" })).not.toBeInTheDocument();
    expect(posted.cancelled).toEqual([8]);
  });

  it("should say session, not sessions, for a run of one session", async () => {
    setApiKey(KEY);
    const statistics = { ...backtestSummary().statistics!, annualizedReturn: null, tradingDays: 1 };
    serveBacktest({ runs: () => [backtestSummary({ statistics })], run: (id) => backtestRun({}, { id, statistics }) });
    renderBacktest();

    const results = await screen.findByRole("region", { name: "Results" });
    const stats = within(results).getByText("Total return", { selector: "dt" }).closest("dl") as HTMLElement;
    expect(within(stats).getByText("Total return", { selector: "dt" }).parentElement?.textContent).toBe(
      "Total return+5.8% n = 1 session THIN",
    );
  });

  it("should show the error state when the API fails as a run is started", async () => {
    setApiKey(KEY);
    const posted = serveBacktest({ start: () => HttpResponse.json({}, { status: 503 }) });
    renderBacktest();

    const { user, setup } = await fillForm({ tickers: "ACME", from: "2026-03-02", to: "2026-06-30", cash: "25000" });
    await user.click(within(setup).getByRole("button", { name: "Run backtest" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The backtests couldn't be loaded");
    expect(alert).toHaveTextContent("Transient: the API failed; try again.");
    expect(posted.started).toHaveLength(1);
  });

  it("should show the run it started, not the newest listed", async () => {
    setApiKey(KEY);
    const posted = serveBacktest({
      runs: () => [backtestSummary()],
      run: (id) => (id === 12 ? runningRun(12) : backtestRun({}, { id })),
      start: () => runningRun(12),
    });
    renderBacktest();

    const { user, setup } = await fillForm({ tickers: "ACME", from: "2026-03-02", to: "2026-06-30", cash: "25000" });
    await user.click(within(setup).getByRole("button", { name: "Run backtest" }));

    expect(await screen.findByRole("region", { name: "Running" })).toBeInTheDocument();
    expect(posted.read.at(-1)).toBe(12);
  });

  it("should say once that no figure is an edge, a grade or a forecast", async () => {
    setApiKey(KEY);
    serveBacktest();
    const { container } = renderBacktest();

    await screen.findByRole("region", { name: "Results" });
    expect(container.textContent?.split(DISCLAIMER)).toHaveLength(2);
    expect(DISCLAIMER).toBe(HISTORY_DISCLAIMER);
    expect(DISCLAIMER).toMatch(ADVICE);
  });
});

describe("readForm", () => {
  const form = (fields: Record<string, string>) => {
    const data = new FormData();
    for (const [name, value] of Object.entries({
      tickers: "ACME",
      from: "2026-03-02",
      to: "2026-06-30",
      startingCash: "25000",
      ruleSetId: "",
      spreadFraction: "25",
      commissionPerContract: "0",
      ...fields,
    })) {
      data.set(name, value);
    }
    return data;
  };

  it("should refuse an end after today, a range over 1,096 days and more than 10 tickers", () => {
    expect(readForm(form({ to: "2026-12-02" }), "2026-12-01").errors).toEqual({
      to: ["The last date cannot be after today."],
    });
    expect(readForm(form({ from: "2023-11-30", to: "2026-11-30" }), "2026-12-01").errors).toEqual({
      to: ["A run covers at most 1,096 days."],
    });
    expect(readForm(form({ from: "2023-12-01", to: "2026-11-30" }), "2026-12-01").errors).toBeUndefined();
    expect(readForm(form({ tickers: "A B C D E F G H I J K" }), "2026-12-01").errors).toEqual({
      tickers: ["Enter 1 to 10 tickers, separated by commas."],
    });
    expect(readForm(form({ tickers: "ACME, 1BAD" }), "2026-12-01").errors).toEqual({
      tickers: ["Enter tickers such as SPY, separated by commas."],
    });
  });

  it("should refuse a fill percent over 50 and cash of 0, and send a chosen rule set by id", () => {
    expect(readForm(form({ spreadFraction: "50.5", startingCash: "0" }), "2026-12-01").errors).toEqual({
      spreadFraction: ["Enter a percent from 0 to 50."],
      startingCash: ["Enter cash above $0 and at most $100,000,000."],
    });
    expect(readForm(form({ ruleSetId: "4", spreadFraction: "0" }), "2026-12-01").request).toMatchObject({
      ruleSetId: 4,
      spreadFraction: 0,
    });
  });

  it("should count today as the UTC date, as the API does, wherever the browser is", () => {
    try {
      // Late evening in Chicago is already the next day in UTC; a local date would say the 1st.
      vi.stubEnv("TZ", "America/Chicago");
      const evening = new Date("2026-12-01T23:30:00-06:00");
      expect(evening.getDate()).toBe(1);
      expect(utcToday(evening)).toBe("2026-12-02");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

function entryRules() {
  return {
    minDaysToExpiry: 30,
    maxDaysToExpiry: 45,
    minDelta: 0.2,
    maxDelta: 0.3,
    minOpenInterest: 100,
    maxSpreadPercent: 10,
  };
}

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import { setApiKey } from "../api/client.ts";
import type { HistoryView } from "../api/history.ts";
import { syntheticKey } from "../test/credentials.ts";
import { emptyHistory, history } from "../test/history.ts";
import { server } from "../test/server.ts";
import { DISCLAIMER, History, HistoryError, HistoryLoading } from "./History.tsx";
import { historyAction, historyLoader } from "./historyData.ts";

const KEY = syntheticKey("test", 20);

function renderHistory(entry = "/history") {
  const Stub = createRoutesStub([
    {
      path: "/history",
      Component: History,
      loader: historyLoader,
      action: historyAction,
      ErrorBoundary: HistoryError,
      HydrateFallback: HistoryLoading,
    },
  ]);
  return render(<Stub initialEntries={[entry]} />);
}

/** Serves GET /api/history/ with `answer` for each query, and records the queries asked. */
function serveHistory(answer: (query: URLSearchParams) => HistoryView | Response = () => history()) {
  const asked: URLSearchParams[] = [];
  server.use(
    http.get("/api/history/", ({ request }) => {
      const query = new URL(request.url).searchParams;
      asked.push(query);
      const view = answer(query);
      return view instanceof Response ? view : HttpResponse.json(view);
    }),
  );
  return asked;
}

function panel(name: string) {
  return screen.getByRole("region", { name: new RegExp(`^${name}`) });
}

describe("History", () => {
  it("should ask for the API key when the API answers 401", async () => {
    setApiKey(null);
    serveHistory(() => new HttpResponse(null, { status: 401 }));
    renderHistory();

    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
  });

  it("should keep the key and show the error when the key lacks the permission", async () => {
    setApiKey(KEY);
    serveHistory(() => HttpResponse.json({ title: "Forbidden" }, { status: 403 }));
    renderHistory();

    expect(await screen.findByRole("alert")).toHaveTextContent("this API key does not hold the permission");
    expect(screen.queryByLabelText("API key")).not.toBeInTheDocument();
    expect(localStorage.getItem("wheel-strategy-dashboard.api-key")).toBe(KEY);
  });

  it("should show every measure with its sample size when the measures are read", async () => {
    setApiKey(KEY);
    serveHistory();
    renderHistory();

    await screen.findByRole("heading", { name: "How accurate the dashboard's figures have been" });
    expect(panel("Projected against realized return")).toHaveTextContent("n = 3");
    expect(within(panel("Projected against realized return")).getByRole("row", { name: /^UMBR/ })).toHaveTextContent(
      "UMBR2026-11-1318.4%23.0%",
    );

    const assignment = panel("Assignment rate by delta at entry");
    expect(assignment).toHaveTextContent("n = 92");
    expect(within(assignment).getByRole("row", { name: /^0\.20–0\.25/ })).toHaveTextContent("0.20–0.25613.6%44");

    const picks = panel("Scan candidates followed to expiry");
    expect(picks).toHaveTextContent("n = 1,284 reached expiry · 214 not yet followed");
    expect(within(picks).getByRole("row", { name: /^Expired worthless/ })).toHaveTextContent("1,01679.1%");
    expect(within(picks).getByRole("row", { name: /^Would have hit a cutoff first/ })).toHaveTextContent("1007.8%");
    expect(picks).toHaveTextContent("First cutoff: Profit-take 80 · Strike tested 20");

    const cutoffs = panel("How often each cutoff fired");
    expect(cutoffs).toHaveTextContent("price change over the following 10 trading days");
    expect(within(cutoffs).getByRole("row", { name: /^Profit-take/ })).toHaveTextContent(
      "822 of 1,28464.0%+1.2% n = 790",
    );
    expect(within(cutoffs).getByRole("row", { name: /^Roll at N DTE/ })).toHaveTextContent("−0.4%");
  });

  it("should flag each figure whose sample is under twenty as thin when the sample is small", async () => {
    setApiKey(KEY);
    serveHistory();
    renderHistory();

    const projected = await screen.findByRole("region", { name: /^Projected against realized return/ });
    expect(within(projected).getByRole("heading")).toHaveTextContent("THIN");
    expect(within(panel("Assignment rate by delta at entry")).getByRole("heading")).not.toHaveTextContent("THIN");
    expect(
      within(panel("Assignment rate by delta at entry")).getByRole("row", { name: /^0\.25–0\.30/ }),
    ).toHaveTextContent("17 THIN");
    expect(
      within(panel("Assignment rate by delta at entry")).getByRole("row", { name: /^0\.20–0\.25/ }),
    ).not.toHaveTextContent("THIN");
    const cutoffs = panel("How often each cutoff fired");
    expect(within(cutoffs).getByRole("row", { name: /^Strike tested/ })).toHaveTextContent("−3.1% n = 12 THIN");
    expect(within(cutoffs).getByRole("row", { name: /^Stop/ })).toHaveTextContent("0 of 0 THIN——");
    expect(within(cutoffs).getByRole("row", { name: /^Profit-take/ })).not.toHaveTextContent("THIN");
    expect(screen.getByText(/A sample under 20 is marked/)).toBeInTheDocument();
  });

  it("should show what the realized return was computed from when it is hovered", async () => {
    setApiKey(KEY);
    serveHistory();
    const user = userEvent.setup();
    renderHistory();

    const row = within(await screen.findByRole("region", { name: /^Projected against realized return/ })).getByRole(
      "row",
      {
        name: /^UMBR/,
      },
    );
    await user.hover(within(row).getByRole("button", { name: "23.0%" }));

    const inputs = screen.getByRole("tooltip");
    expect(inputs).toHaveTextContent("UMBR · realized 23.0%");
    expect(inputs).toHaveTextContent("Profit+$105.84, net of fees");
    expect(inputs).toHaveTextContent("Capital$6,000.00, the put's collateral");
    expect(inputs).toHaveTextContent("Held28 days, 2026-10-16 to 2026-11-13");
    expect(inputs).toHaveTextContent("Formula105.84 ÷ 6,000.00 × 365 ÷ 28");
  });

  it("should show what the projection was computed from, and its scan, when it is hovered", async () => {
    setApiKey(KEY);
    serveHistory();
    const user = userEvent.setup();
    renderHistory();

    const row = within(await screen.findByRole("region", { name: /^Projected against realized return/ })).getByRole(
      "row",
      {
        name: /^UMBR/,
      },
    );
    await user.hover(within(row).getByRole("button", { name: "18.4%" }));

    const inputs = screen.getByRole("tooltip");
    expect(inputs).toHaveTextContent("UMBR · projected 18.4%");
    expect(inputs).toHaveTextContent("Premium credit1.21 × 100 = $121.00, at the bid-ask mid");
    expect(inputs).toHaveTextContent("Collateral$6,000.00, 100 × strike");
    expect(inputs).toHaveTextContent("DTE40");
    expect(inputs).toHaveTextContent("Formula121.00 ÷ 6,000.00 × 365 ÷ 40");
    expect(inputs).toHaveTextContent("Feesnot taken off: the return is before fees");
    expect(inputs).toHaveTextContent("ScanCandidate 812, quoted 2026-10-16 10:15 ET");
  });

  it("should show the longest outcome label on the rate chart without clipping it", async () => {
    setApiKey(KEY);
    serveHistory();
    renderHistory();

    const picks = await screen.findByRole("region", { name: /^Scan candidates followed to expiry/ });
    const label = within(picks)
      .getAllByText("Would have hit a cutoff first")
      .find((node) => node.classList.contains("rate-label"));
    expect(label).toBeDefined();
    expect(label?.closest("svg")).toBeNull();
    expect(label?.textContent).toBe("Would have hit a cutoff first");
    expect(getComputedStyle(label as HTMLElement).overflow).toBe("visible");
  });

  it("should draw the rate charts when the fixture has closed cycles and followed puts", async () => {
    setApiKey(KEY);
    serveHistory();
    renderHistory();

    expect(await screen.findByRole("img", { name: "Assignment rate by delta at entry" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Share of scan candidates followed to expiry" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "How often each cutoff fired" })).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /^UMBR/ })).toBeInTheDocument();
  });

  it("should say why a realized return is missing when the cycle opened and closed the same day", async () => {
    setApiKey(KEY);
    serveHistory();
    renderHistory();

    const row = within(await screen.findByRole("region", { name: /^Projected against realized return/ })).getByRole(
      "row",
      {
        name: /^WAYN/,
      },
    );
    expect(row).toHaveTextContent("—");
    expect(within(row).getByTitle("Opened and closed the same day, so no annualized return")).toBeInTheDocument();
  });

  it("should explain that History fills as cycles close when nothing has been measured", async () => {
    setApiKey(KEY);
    serveHistory(() => emptyHistory());
    renderHistory();

    expect(await screen.findByRole("heading", { name: "Nothing to measure yet" })).toBeInTheDocument();
    expect(screen.getByText("History fills as cycles close and scanned puts reach expiry.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /^Projected against realized return/ })).not.toBeInTheDocument();
  });

  it("should say nothing was measured for the filter when a filtered view has nothing in it", async () => {
    setApiKey(KEY);
    serveHistory((query) => (query.has("ticker") ? emptyHistory() : history()));
    renderHistory("/history?ticker=UMBR&from=2026-01-01&to=2026-02-01");

    expect(
      await screen.findByRole("heading", { name: "Nothing measured for this ticker and dates" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Choose another ticker or dates, or clear the filter to see every measure."),
    ).toBeInTheDocument();
    expect(screen.queryByText("History fills as cycles close and scanned puts reach expiry.")).not.toBeInTheDocument();
  });

  it("should count the puts waiting to be followed when nothing has been measured yet", async () => {
    setApiKey(KEY);
    serveHistory(() => emptyHistory(37));
    renderHistory();

    await screen.findByRole("heading", { name: "Nothing to measure yet" });
    expect(screen.getByText("37 scanned puts have not reached expiry or been read yet.")).toBeInTheDocument();
  });

  it("should measure one ticker over the dates chosen when the filter is applied", async () => {
    setApiKey(KEY);
    const asked = serveHistory((query) => history({ ticker: query.get("ticker") }));
    const user = userEvent.setup();
    renderHistory();

    await user.selectOptions(await screen.findByLabelText("Ticker"), "UMBR");
    await user.type(screen.getByLabelText("From"), "2026-06-01");
    await user.type(screen.getByLabelText("To"), "2026-12-08");
    await user.click(screen.getByRole("button", { name: "Apply" }));

    await screen.findByText("Measured for UMBR, 2026-06-01 to 2026-12-08.");
    expect(Object.fromEntries(asked.at(-1)!)).toEqual({ ticker: "UMBR", from: "2026-06-01", to: "2026-12-08" });
    expect(screen.getByLabelText("Ticker")).toHaveValue("UMBR");
    expect(screen.getByLabelText("From")).toHaveValue("2026-06-01");
  });

  it("should measure every ticker over all dates when the address holds no filter", async () => {
    setApiKey(KEY);
    const asked = serveHistory();
    renderHistory();

    await screen.findByText("Measured over every ticker and date.");
    expect([...asked[0]!]).toEqual([]);
    expect(screen.getByLabelText("Ticker")).toHaveValue("");
  });

  it("should name the field and show no measure when To is before From", async () => {
    setApiKey(KEY);
    const asked = serveHistory();
    renderHistory("/history?from=2026-12-08&to=2026-06-01");

    expect(await screen.findByText("Enter a date on or after From.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /^Projected against realized return/ })).not.toBeInTheDocument();
    // Only the unfiltered measures are read, for the tickers to choose from.
    expect(asked.map((query) => [...query])).toEqual([[]]);
    expect(screen.getByRole("option", { name: "UMBR" })).toBeInTheDocument();
  });

  it("should show the API's reason under the field when the API refuses the filter", async () => {
    setApiKey(KEY);
    serveHistory((query) =>
      query.has("ticker")
        ? HttpResponse.json(
            {
              title: "Validation",
              errors: { ticker: ["Enter a ticker such as SPY, or leave it out for every ticker."] },
            },
            { status: 400 },
          )
        : history({ thinBelow: 25 }),
    );
    renderHistory("/history?ticker=TOO-LONG");

    expect(
      await screen.findByText("Enter a ticker such as SPY, or leave it out for every ticker."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /^How often each cutoff fired/ })).not.toBeInTheDocument();
    // The thin threshold is the one the API gave with the unfiltered measures, never a number of the tab's own.
    expect(screen.getByText(/A sample under 25 is marked/)).toBeInTheDocument();
  });

  it("should show the DELAYED badge and when the measures were taken when the paths are not live", async () => {
    setApiKey(KEY);
    serveHistory();
    renderHistory();

    const badge = await screen.findByText("DELAYED");
    expect(badge.closest("p")).toHaveTextContent("DELAYED paths · measured 2026-12-08 10:15 ET");
  });

  // FR-19, FR-20: History reports what happened. No copy on the tab, its hovers, titles, empty state or error and key
  // states words a measure as an edge, a grade, a forecast or advice, but for the one sentence that says none is.
  const ADVICE =
    /\b(edge\w*|grade\w*|forecast\w*|predict\w*|expect\w*|advi[cs]\w*|buy\w*|sell\w*|recommend\w*|should|best|opportunit\w*)\b/i;

  /** Every word the user can be shown: the text, and each title and accessible label. */
  function shownWords(root: HTMLElement): string {
    const attributes = [...root.querySelectorAll("[title], [aria-label]")].map(
      (element) => `${element.getAttribute("title") ?? ""} ${element.getAttribute("aria-label") ?? ""}`,
    );
    return [root.textContent ?? "", ...attributes].join(" ").replaceAll(DISCLAIMER, "");
  }

  it("should say once that no figure is an edge, a grade or a forecast", async () => {
    setApiKey(KEY);
    serveHistory();
    const { container } = renderHistory();

    await screen.findByRole("region", { name: /^How often each cutoff fired/ });
    expect(container.textContent?.split(DISCLAIMER)).toHaveLength(2);
    expect(DISCLAIMER).toMatch(ADVICE);
  });

  it("should word nothing as an edge, a grade, a forecast or advice when the measures and their hovers are shown", async () => {
    setApiKey(KEY);
    serveHistory();
    const user = userEvent.setup();
    const { container } = renderHistory();

    await screen.findByRole("region", { name: /^How often each cutoff fired/ });
    const seen = [shownWords(container)];
    for (const cell of within(panel("Projected against realized return")).getAllByRole("button")) {
      await user.hover(cell);
      seen.push(shownWords(screen.getByRole("tooltip")));
      await user.unhover(cell);
    }

    expect(seen.length).toBeGreaterThan(2);
    for (const words of seen) {
      expect(words).not.toMatch(ADVICE);
    }
  });

  it("should word nothing as an edge, a grade, a forecast or advice in the empty, error and key states", async () => {
    serveHistory(() => new HttpResponse(null, { status: 401 }));
    const key = renderHistory();
    await screen.findByLabelText("API key");
    expect(shownWords(key.container)).not.toMatch(ADVICE);
    key.unmount();

    setApiKey(KEY);
    serveHistory(() => emptyHistory(3));
    const empty = renderHistory();
    await screen.findByRole("heading", { name: "Nothing to measure yet" });
    expect(shownWords(empty.container)).not.toMatch(ADVICE);
    empty.unmount();

    serveHistory((query) => (query.has("ticker") ? emptyHistory() : history()));
    const filtered = renderHistory("/history?ticker=UMBR");
    await screen.findByRole("heading", { name: "Nothing measured for this ticker and dates" });
    expect(shownWords(filtered.container)).not.toMatch(ADVICE);
    filtered.unmount();

    serveHistory(() =>
      HttpResponse.json({ title: "Error", detail: "Error: the store did not answer." }, { status: 500 }),
    );
    const failed = renderHistory();
    await screen.findByRole("alert", {}, { timeout: 3000 });
    expect(shownWords(failed.container)).not.toMatch(ADVICE);
  });

  it("should show the error state when the measures cannot be read", async () => {
    setApiKey(KEY);
    serveHistory(() =>
      HttpResponse.json({ title: "Error", detail: "Error: the store did not answer." }, { status: 500 }),
    );
    renderHistory();

    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent(
      "The measures couldn't be loaded",
    );
  });
});

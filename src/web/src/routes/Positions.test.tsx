import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import { setApiKey } from "../api/client.ts";
import type { Cycle } from "../api/positions.ts";
import { syntheticKey } from "../test/credentials.ts";
import {
  assigned,
  callOpen,
  closed,
  closedWithVoidLeg,
  page,
  putOpen,
  putWithVoidExpiry,
  soldClosed,
  voidClosed,
  voidCycle,
} from "../test/cycles.ts";
import { server } from "../test/server.ts";
import { Positions, PositionsLoading } from "./Positions.tsx";
import { positionsAction, positionsLoader } from "./positionsData.ts";

const KEY = syntheticKey("test", 20);

function renderPositions() {
  const Stub = createRoutesStub([
    {
      path: "/positions",
      Component: Positions,
      loader: positionsLoader,
      action: positionsAction,
      HydrateFallback: PositionsLoading,
    },
  ]);
  return render(<Stub initialEntries={["/positions"]} />);
}

/** Serves the cycles lists from a state that each recorded leg moves on to the next. */
function serveCycles(steps: { open: Cycle[]; closed: Cycle[]; voided?: Cycle[] }[]) {
  let step = 0;
  const posted: unknown[] = [];
  server.use(
    http.get("/api/positions/cycles", ({ request }) => {
      const state = new URL(request.url).searchParams.get("state");
      const at = steps[step];
      return HttpResponse.json(page(state === "closed" ? at.closed : state === "void" ? (at.voided ?? []) : at.open));
    }),
    http.post("/api/positions/cycles", async ({ request }) => {
      posted.push(await request.json());
      step++;
      return HttpResponse.json(steps[step].open[0], { status: 201 });
    }),
    http.post("/api/positions/cycles/:id/legs", async ({ request }) => {
      posted.push(await request.json());
      step++;
      return HttpResponse.json(steps[step].open[0] ?? steps[step].closed[0], { status: 201 });
    }),
  );
  return posted;
}

async function recordLeg(user: ReturnType<typeof userEvent.setup>, kind: string, fields: Record<string, string>) {
  await user.click(await screen.findByRole("button", { name: "Record a leg" }));
  const form = screen.getByRole("form", { name: "Record a leg" });
  await user.selectOptions(within(form).getByLabelText("Leg"), kind);
  for (const [label, value] of Object.entries(fields)) {
    const input = within(form).getByLabelText(label);
    if (input instanceof HTMLSelectElement) {
      await user.selectOptions(input, value);
    } else {
      await user.clear(input);
      await user.type(input, value);
    }
  }
  await user.click(within(form).getByRole("button", { name: "Save leg" }));
}

describe("Positions", () => {
  it("should ask for the API key when the API answers 401", async () => {
    server.use(http.get("/api/positions/cycles", () => new HttpResponse(null, { status: 401 })));
    renderPositions();

    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
  });

  it("should present the entered key on its calls when the key is submitted", async () => {
    let presented: string | null = null;
    server.use(
      http.get("/api/positions/cycles", ({ request }) => {
        const key = request.headers.get("X-Api-Key");
        if (key === null) {
          return new HttpResponse(null, { status: 401 });
        }
        presented = key;
        return HttpResponse.json(page([]));
      }),
    );
    const user = userEvent.setup();
    renderPositions();

    await user.type(await screen.findByLabelText("API key"), KEY);
    await user.click(screen.getByRole("button", { name: "Use key" }));

    expect(await screen.findByText("No cycles recorded yet")).toBeInTheDocument();
    expect(presented).toBe(KEY);
  });

  it("should take a cycle from its first put to the closed list when each leg is recorded", async () => {
    setApiKey(KEY);
    const posted = serveCycles([
      { open: [], closed: [] },
      { open: [putOpen], closed: [] },
      { open: [assigned], closed: [] },
      { open: [callOpen], closed: [] },
      { open: [], closed: [closed] },
    ]);
    const user = userEvent.setup();
    renderPositions();
    expect(await screen.findByText("No cycles recorded yet")).toBeInTheDocument();

    await recordLeg(user, "Sell cash-secured put", {
      Underlying: "GLBX",
      Strike: "110",
      Expiry: "2026-11-20",
      Contracts: "1",
      "Premium / share": "2.80",
      Fees: "0.65",
      "Fill time (ET)": "2026-10-20T10:00",
    });
    const cycle = await screen.findByRole("article", { name: /GLBX · put open/ });
    expect(within(cycle).getByText("$279.35")).toBeInTheDocument();
    expect(within(cycle).getByText("— until assigned")).toBeInTheDocument();

    await recordLeg(user, "Assignment", { Cycle: "7", Fees: "0", "Fill time (ET)": "2026-11-20T16:00" });
    expect(await screen.findByRole("article", { name: /GLBX · 100 shares held, no call open/ })).toBeInTheDocument();

    await recordLeg(user, "Sell covered call", {
      Cycle: "7",
      Strike: "115",
      Expiry: "2027-01-08",
      Contracts: "1",
      "Premium / share": "1.90",
      Fees: "0.65",
      "Fill time (ET)": "2026-11-24T10:00",
    });
    const withCall = await screen.findByRole("article", { name: /GLBX · 100 shares held, covered call open/ });
    expect(within(withCall).getByText("Cost basis").nextElementSibling).toHaveTextContent("105.31");
    expect(within(withCall).getByText("Premium to date").nextElementSibling).toHaveTextContent("$468.70");

    await recordLeg(user, "Called away", { Cycle: "7", Fees: "0", "Fill time (ET)": "2027-01-08T16:00" });
    const closedList = await screen.findByRole("region", { name: "Closed cycles · 1" });
    const row = within(closedList).getByRole("row", { name: /GLBX/ });
    expect(within(row).getByText("+$968.70")).toBeInTheDocument();
    expect(within(row).getByText("40.2%")).toBeInTheDocument();
    expect(screen.queryByRole("article")).not.toBeInTheDocument();

    expect(posted[0]).toEqual({
      underlying: "GLBX",
      leg: {
        kind: "sellCashSecuredPut",
        filledAt: "2026-10-20T10:00:00-04:00",
        fees: 0.65,
        contracts: 1,
        strike: 110,
        expiry: "2026-11-20",
        premiumPerShare: 2.8,
      },
    });
    expect(posted[1]).toEqual({ kind: "assignment", filledAt: "2026-11-20T16:00:00-05:00", fees: 0 });
  });

  it("should mark the hit cutoff with the rule that fired when a cutoff has been hit", async () => {
    setApiKey(KEY);
    serveCycles([{ open: [callOpen], closed: [] }]);
    renderPositions();

    const cycle = await screen.findByRole("article", { name: /1 cutoff hit/ });
    const table = within(cycle).getByRole("table", { name: /Cutoffs on the open covered call/ });
    const hit = within(table).getByRole("row", { name: /^Profit-take at 50% of max profit/ });
    expect(within(hit).getByText("HIT")).toBeInTheDocument();
    expect(within(hit).getByText(/^Hit: Profit-take at 50% of max profit/)).toBeInTheDocument();
    expect(within(table).getAllByText("not hit")).toHaveLength(3);
  });

  it("should show the newest underlying price's time above the open cycles", async () => {
    setApiKey(KEY);
    const older: Cycle = {
      ...putOpen,
      prices: { ...putOpen.prices, underlying: { value: 113.5, freshness: "delayed", asOf: "2026-12-08T15:15:00Z" } },
    };
    const newer: Cycle = {
      ...putOpen,
      id: 98,
      underlying: "WHLX",
      prices: { ...putOpen.prices, underlying: { value: 41.2, freshness: "delayed", asOf: "2026-12-08T16:05:00Z" } },
    };
    serveCycles([{ open: [older, newer], closed: [] }]);
    renderPositions();

    expect(await screen.findByText(/prices as of 11:05 ET$/)).toBeInTheDocument();
  });

  it("should time a hit profit-take by the option's buy-back price and strike tested by the underlying's", async () => {
    setApiKey(KEY);
    const tested: Cycle = {
      ...callOpen,
      prices: {
        ...callOpen.prices,
        underlying: { value: 114.9, freshness: "delayed", asOf: "2026-12-08T15:15:00Z" },
        optionBuyBack: { value: 0.88, freshness: "delayed", asOf: "2026-12-08T15:45:00Z" },
      },
      cutoffs: callOpen.cutoffs.map((c) => (c.kind === "strikeTested" ? { ...c, current: 114.9, hit: true } : c)),
    };
    serveCycles([{ open: [tested], closed: [] }]);
    renderPositions();

    const cycle = await screen.findByRole("article", { name: /2 cutoffs hit/ });
    const table = within(cycle).getByRole("table", { name: /Cutoffs on the open covered call/ });
    const profitTake = within(table).getByRole("row", { name: /^Profit-take at 50% of max profit/ });
    expect(within(profitTake).getByText(/as of 2026-12-08 10:45 ET$/)).toBeInTheDocument();
    const strike = within(table).getByRole("row", { name: /^Roll when the strike is tested/ });
    expect(within(strike).getByText(/as of 2026-12-08 10:15 ET$/)).toBeInTheDocument();
  });

  it("should show the API's validation error on the field it names when a leg is refused", async () => {
    setApiKey(KEY);
    serveCycles([{ open: [putOpen], closed: [] }]);
    server.use(
      http.post("/api/positions/cycles/:id/legs", () =>
        HttpResponse.json(
          {
            title: "Validation",
            status: 400,
            detail: "Validation: correct the fields named and send it again.",
            errors: { buyBackPerShare: ["Enter the buy-back price per share."] },
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPositions();
    await screen.findByRole("article", { name: /GLBX/ });

    await recordLeg(user, "Buy to close", { Cycle: "7", "Fill time (ET)": "2026-11-02T11:30" });

    const field = await screen.findByLabelText("Buy-back / share");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription("Enter the buy-back price per share.");
  });

  it("should name the transition the API refused when the leg cannot follow the cycle", async () => {
    setApiKey(KEY);
    serveCycles([{ open: [putOpen], closed: [] }]);
    server.use(
      http.post("/api/positions/cycles/:id/legs", () =>
        HttpResponse.json(
          {
            title: "Validation",
            status: 400,
            errors: { kind: ["A covered call is sold while another option is open."] },
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPositions();
    await screen.findByRole("article", { name: /GLBX/ });

    await recordLeg(user, "Sell covered call", {
      Cycle: "7",
      Strike: "115",
      Expiry: "2027-01-08",
      "Premium / share": "1.90",
      "Fill time (ET)": "2026-11-24T10:00",
    });

    expect(await screen.findByLabelText("Leg")).toHaveAccessibleDescription(
      "A covered call is sold while another option is open.",
    );
  });

  it("should send the corrected leg to the leg's own route when a leg is edited", async () => {
    setApiKey(KEY);
    serveCycles([{ open: [putOpen], closed: [] }]);
    let edited: { path: string; body: unknown } | null = null;
    server.use(
      http.put("/api/positions/cycles/:id/legs/:legId", async ({ request, params }) => {
        edited = { path: `${params.id}/${params.legId}`, body: await request.json() };
        return HttpResponse.json(putOpen);
      }),
    );
    const user = userEvent.setup();
    renderPositions();

    await user.click(await screen.findByRole("button", { name: "Edit Sell cash-secured put of 2026-10-20" }));
    const form = screen.getByRole("form", { name: "Correct a leg" });
    await user.clear(within(form).getByLabelText("Fees"));
    await user.type(within(form).getByLabelText("Fees"), "1.30");
    await user.click(within(form).getByRole("button", { name: "Save correction" }));

    await screen.findByRole("button", { name: "Record a leg" });
    expect(edited).toEqual({
      path: "7/1",
      body: {
        kind: "sellCashSecuredPut",
        filledAt: "2026-10-20T10:00:00-04:00",
        fees: 1.3,
        contracts: 1,
        strike: 110,
        expiry: "2026-11-20",
        premiumPerShare: 2.8,
      },
    });
  });

  it("should close the cycle at the sale price when the shares are sold", async () => {
    setApiKey(KEY);
    const posted = serveCycles([
      { open: [assigned], closed: [] },
      { open: [], closed: [soldClosed] },
    ]);
    const user = userEvent.setup();
    renderPositions();
    await screen.findByRole("article", { name: /GLBX · 100 shares held, no call open/ });

    await recordLeg(user, "Shares sold", {
      Cycle: "7",
      "Sale price / share": "108.40",
      Fees: "1.30",
      "Fill time (ET)": "2026-12-21T10:00",
    });

    const closedList = await screen.findByRole("region", { name: "Closed cycles · 1" });
    const row = within(closedList).getByRole("row", { name: /GLBX/ });
    expect(within(row).getByText("shares sold")).toBeInTheDocument();
    expect(within(row).getByText("+$118.05")).toBeInTheDocument();
    expect(posted[0]).toEqual({
      kind: "sharesSold",
      filledAt: "2026-12-21T10:00:00-05:00",
      fees: 1.3,
      salePricePerShare: 108.4,
    });
  });

  it("should keep a void leg listed and struck through, with its reason and a restore, when a leg is void", async () => {
    setApiKey(KEY);
    serveCycles([{ open: [putWithVoidExpiry], closed: [] }]);
    renderPositions();

    const cycle = await screen.findByRole("article", { name: /GLBX · put open/ });
    const row = within(cycle).getByRole("row", { name: /Expire VOID · Entered on the wrong cycle/ });
    expect(within(row).getByRole("button", { name: "Restore Expire of 2026-10-21" })).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /^Edit/ })).not.toBeInTheDocument();
    expect(within(cycle).getByText("$279.35")).toBeInTheDocument();
  });

  it("should send the reason to the leg's void route and refresh when a leg is voided", async () => {
    setApiKey(KEY);
    const steps = [
      { open: [putOpen], closed: [] },
      { open: [putWithVoidExpiry], closed: [] },
    ];
    let step = 0;
    let voided: { path: string; body: unknown } | null = null;
    server.use(
      http.get("/api/positions/cycles", ({ request }) => {
        const state = new URL(request.url).searchParams.get("state");
        return HttpResponse.json(page(state === "open" ? steps[step].open : []));
      }),
      http.post("/api/positions/cycles/:id/legs/:legId/void", async ({ request, params }) => {
        voided = { path: `${params.id}/${params.legId}`, body: await request.json() };
        step = 1;
        return HttpResponse.json(putWithVoidExpiry);
      }),
    );
    const user = userEvent.setup();
    renderPositions();

    await user.click(await screen.findByRole("button", { name: "Void Sell cash-secured put of 2026-10-20" }));
    const form = screen.getByRole("form", { name: "Void Sell cash-secured put of 2026-10-20" });
    await user.type(within(form).getByLabelText("Reason (optional)"), "Wrong ticker");
    await user.click(within(form).getByRole("button", { name: "Void Sell cash-secured put of 2026-10-20" }));

    expect(await screen.findByRole("row", { name: /Expire VOID/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("form", { name: /^Void/ })).not.toBeInTheDocument());
    expect(voided).toEqual({ path: "7/1", body: { reason: "Wrong ticker" } });
  });

  it("should show the API's refusal in the void form when a later leg needs the leg", async () => {
    setApiKey(KEY);
    serveCycles([{ open: [assigned], closed: [] }]);
    server.use(
      http.post("/api/positions/cycles/:id/legs/:legId/void", () =>
        HttpResponse.json(
          {
            title: "Validation",
            status: 400,
            errors: { legs: ["Leg 2 (assignment): The leg settles no open option."] },
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPositions();

    await user.click(await screen.findByRole("button", { name: "Void Sell cash-secured put of 2026-10-20" }));
    const form = screen.getByRole("form", { name: "Void Sell cash-secured put of 2026-10-20" });
    await user.click(within(form).getByRole("button", { name: "Void Sell cash-secured put of 2026-10-20" }));

    expect(await within(form).findByRole("alert")).toHaveTextContent(
      "Leg 2 (assignment): The leg settles no open option.",
    );
  });

  it("should move the cycle to the void list and restore it from there when a cycle is voided", async () => {
    setApiKey(KEY);
    const steps = [
      { open: [putOpen], closed: [], voided: [] },
      { open: [], closed: [], voided: [voidCycle] },
      { open: [putOpen], closed: [], voided: [] },
    ];
    let step = 0;
    const calls: string[] = [];
    server.use(
      http.get("/api/positions/cycles", ({ request }) => {
        const state = new URL(request.url).searchParams.get("state");
        const at = steps[step];
        return HttpResponse.json(page(state === "closed" ? at.closed : state === "void" ? at.voided : at.open));
      }),
      http.post("/api/positions/cycles/:id/void", async ({ request, params }) => {
        calls.push(`void ${params.id} ${JSON.stringify(await request.json())}`);
        step = 1;
        return HttpResponse.json(voidCycle);
      }),
      http.post("/api/positions/cycles/:id/restore", ({ params }) => {
        calls.push(`restore ${params.id}`);
        step = 2;
        return HttpResponse.json(putOpen);
      }),
    );
    const user = userEvent.setup();
    renderPositions();

    await user.click(await screen.findByRole("button", { name: "Void the GLBX cycle" }));
    const form = screen.getByRole("form", { name: "Void the GLBX cycle" });
    await user.type(within(form).getByLabelText("Reason (optional)"), "Never traded");
    await user.click(within(form).getByRole("button", { name: "Void the GLBX cycle" }));

    const list = await screen.findByRole("region", { name: "Void cycles · 1" });
    expect(within(list).getByRole("row", { name: /GLBX .* Never traded/ })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Open cycles · 0" })).toBeInTheDocument();

    await user.click(within(list).getByRole("button", { name: "Restore the GLBX cycle of 2026-10-20" }));

    expect(await screen.findByRole("article", { name: /GLBX · put open/ })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /Void cycles/ })).not.toBeInTheDocument();
    expect(calls).toEqual(['void 7 {"reason":"Never traded"}', "restore 7"]);
  });
  it("should void a closed cycle from the closed list and restore it from the void list when it was recorded by mistake", async () => {
    setApiKey(KEY);
    const steps = [
      { closed: [closed], voided: [] },
      { closed: [], voided: [voidClosed] },
      { closed: [closed], voided: [] },
    ];
    let step = 0;
    const calls: string[] = [];
    server.use(
      http.get("/api/positions/cycles", ({ request }) => {
        const state = new URL(request.url).searchParams.get("state");
        const at = steps[step];
        return HttpResponse.json(page(state === "closed" ? at.closed : state === "void" ? at.voided : []));
      }),
      http.post("/api/positions/cycles/:id/void", async ({ request, params }) => {
        calls.push(`void ${params.id} ${JSON.stringify(await request.json())}`);
        step = 1;
        return HttpResponse.json(voidClosed);
      }),
      http.post("/api/positions/cycles/:id/restore", ({ params }) => {
        calls.push(`restore ${params.id}`);
        step = 2;
        return HttpResponse.json(closed);
      }),
    );
    const user = userEvent.setup();
    renderPositions();

    const closedList = await screen.findByRole("region", { name: "Closed cycles · 1" });
    await user.click(within(closedList).getByRole("button", { name: "Void the GLBX cycle of 2026-10-20" }));
    const form = screen.getByRole("form", { name: "Void the GLBX cycle of 2026-10-20" });
    await user.type(within(form).getByLabelText("Reason (optional)"), "Duplicate of another cycle");
    await user.click(within(form).getByRole("button", { name: "Void the GLBX cycle of 2026-10-20" }));

    const voidList = await screen.findByRole("region", { name: "Void cycles · 1" });
    expect(within(voidList).getByRole("row", { name: /GLBX .* Duplicate of another cycle/ })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Closed cycles · 0" })).toBeInTheDocument();

    await user.click(within(voidList).getByRole("button", { name: "Restore the GLBX cycle of 2026-10-20" }));

    expect(await screen.findByRole("region", { name: "Closed cycles · 1" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /Void cycles/ })).not.toBeInTheDocument();
    expect(calls).toEqual(['void 7 {"reason":"Duplicate of another cycle"}', "restore 7"]);
  });

  it("should void a closed cycle's closing leg from its legs, reopening the cycle, when the leg was recorded by mistake", async () => {
    setApiKey(KEY);
    const steps = [
      { open: [], closed: [closed] },
      { open: [callOpen], closed: [] },
    ];
    let step = 0;
    let voided: { path: string; body: unknown } | null = null;
    server.use(
      http.get("/api/positions/cycles", ({ request }) => {
        const state = new URL(request.url).searchParams.get("state");
        return HttpResponse.json(
          page(state === "closed" ? steps[step].closed : state === "open" ? steps[step].open : []),
        );
      }),
      http.post("/api/positions/cycles/:id/legs/:legId/void", async ({ request, params }) => {
        voided = { path: `${params.id}/${params.legId}`, body: await request.json() };
        step = 1;
        return HttpResponse.json(callOpen);
      }),
    );
    const user = userEvent.setup();
    renderPositions();

    const closedList = await screen.findByRole("region", { name: "Closed cycles · 1" });
    const toggle = within(closedList).getByRole("button", { name: "Legs of the GLBX cycle of 2026-10-20" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const legs = within(closedList).getByRole("table", { name: "Legs of the GLBX cycle of 2026-10-20" });
    expect(within(legs).getAllByRole("row")).toHaveLength(5);

    await user.click(within(legs).getByRole("button", { name: "Void Called away of 2027-01-08" }));
    const form = screen.getByRole("form", { name: "Void Called away of 2027-01-08" });
    await user.type(within(form).getByLabelText("Reason (optional)"), "Not called yet");
    await user.click(within(form).getByRole("button", { name: "Void Called away of 2027-01-08" }));

    expect(
      await screen.findByRole("article", { name: /GLBX · 100 shares held, covered call open/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Closed cycles · 0" })).toBeInTheDocument();
    expect(voided).toEqual({ path: "7/4", body: { reason: "Not called yet" } });
  });

  it("should list a closed cycle's void leg struck through with a restore when the cycle has one", async () => {
    setApiKey(KEY);
    let restored = "";
    serveCycles([{ open: [], closed: [closedWithVoidLeg] }]);
    server.use(
      http.post("/api/positions/cycles/:id/legs/:legId/restore", ({ params }) => {
        restored = `${params.id}/${params.legId}`;
        return HttpResponse.json(
          { title: "Validation", status: 400, errors: { legs: ["Leg 2 (expire): The leg settles no open option."] } },
          { status: 400 },
        );
      }),
    );
    const user = userEvent.setup();
    renderPositions();

    const closedList = await screen.findByRole("region", { name: "Closed cycles · 1" });
    await user.click(within(closedList).getByRole("button", { name: "Legs of the GLBX cycle of 2026-10-20" }));
    const row = within(closedList).getByRole("row", { name: /Expire VOID · Entered on the wrong cycle/ });
    expect(within(row).queryByRole("button", { name: /^Void/ })).not.toBeInTheDocument();

    await user.click(within(row).getByRole("button", { name: "Restore Expire of 2026-10-21" }));

    expect(await within(row).findByRole("alert")).toHaveTextContent("Leg 2 (expire): The leg settles no open option.");
    expect(restored).toBe("7/6");
  });
});

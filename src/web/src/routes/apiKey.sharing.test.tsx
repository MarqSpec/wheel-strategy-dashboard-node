import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { API_KEY_STORAGE_KEY } from "../api/apiKey.ts";
import { syntheticKey } from "../test/credentials.ts";
import { page } from "../test/cycles.ts";
import { schedule } from "../test/scans.ts";
import { server } from "../test/server.ts";
import { routes } from "../router.tsx";

const KEY = syntheticKey("test", 20);

function answer(request: Request, seen: string[]) {
  const key = request.headers.get("X-Api-Key") ?? "";
  seen.push(key);
  return key === "" ? new HttpResponse(null, { status: 401 }) : null;
}

function renderAt(path: string) {
  const seen: string[] = [];
  server.use(
    http.get("/api/positions/cycles", ({ request }) => answer(request, seen) ?? HttpResponse.json(page([]))),
    http.get("/api/scanner/runs/latest", ({ request }) => {
      const refused = answer(request, seen);
      return (
        refused ?? HttpResponse.json({ title: "NotFound", detail: "NotFound: no scan has ended yet." }, { status: 404 })
      );
    }),
    http.get("/api/scanner/schedule", ({ request }) => answer(request, seen) ?? HttpResponse.json(schedule)),
    http.get("/api/rules/", ({ request }) => answer(request, seen) ?? HttpResponse.json([])),
  );
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return { router, seen };
}

describe("shared API key", () => {
  it("should reuse the key entered on Positions when Scanner opens", async () => {
    const user = userEvent.setup();
    const { router, seen } = renderAt("/positions");

    await user.type(await screen.findByLabelText("API key"), KEY);
    await user.click(screen.getByRole("button", { name: "Use key" }));
    expect(await screen.findByRole("button", { name: "Record a leg" })).toBeInTheDocument();
    expect(localStorage.getItem(API_KEY_STORAGE_KEY)).toBe(KEY);

    const before = seen.length;
    await user.click(screen.getByRole("link", { name: "Scanner" }));
    expect(router.state.location.pathname).toBe("/scanner");
    expect(await screen.findByRole("heading", { name: "Scanner" })).toBeInTheDocument();
    expect(screen.queryByLabelText("API key")).not.toBeInTheDocument();
    expect(seen.slice(before).length).toBeGreaterThan(0);
    expect(seen.slice(before).every((key) => key === KEY)).toBe(true);
  });

  it("should forget the shared key", async () => {
    const user = userEvent.setup();
    renderAt("/positions");

    await user.type(await screen.findByLabelText("API key"), KEY);
    await user.click(screen.getByRole("button", { name: "Use key" }));
    expect(await screen.findByRole("button", { name: "Record a leg" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Forget key" }));
    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
    expect(localStorage.getItem(API_KEY_STORAGE_KEY)).toBeNull();
  });
});

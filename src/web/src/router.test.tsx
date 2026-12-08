import { render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import indexHtml from "../index.html?raw";
import { server } from "./test/server.ts";
import { routes } from "./router.tsx";

const TITLE = "Wheel Strategy Dashboard";

function renderAt(path: string) {
  server.use(http.get("/api/positions/cycles", () => new HttpResponse(null, { status: 401 })));
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

describe("router", () => {
  it("should title the window and the header Wheel Strategy Dashboard", async () => {
    expect(indexHtml).toContain(`<title>${TITLE}</title>`);

    renderAt("/");
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
    expect(document.title).toBe(TITLE);
  });

  it("should replace / with /positions and mark Positions active", async () => {
    const router = renderAt("/");

    expect(await screen.findByRole("heading", { name: "Positions" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/positions");
    expect(router.state.historyAction).toBe("REPLACE");
    expect(screen.getByRole("link", { name: "Positions" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Scanner" })).not.toHaveAttribute("aria-current");
    expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Positions",
      "Scanner",
      "History",
      "Backtest",
    ]);
  });

  it("should replace an unknown path with /positions", async () => {
    const router = renderAt("/not-a-tab");

    expect(await screen.findByRole("heading", { name: "Positions" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/positions");
    expect(router.state.historyAction).toBe("REPLACE");
    expect(screen.queryByRole("heading", { name: "Sorry" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Get started" })).not.toBeInTheDocument();
  });
});

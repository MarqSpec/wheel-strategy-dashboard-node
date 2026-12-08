import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router";

import { DEFAULT_THEME, setTheme, THEME_STORAGE_KEY } from "../theme.ts";
import { RootLayout } from "./RootLayout.tsx";

function renderLayout() {
  const router = createMemoryRouter(
    [{ path: "/", element: <RootLayout />, children: [{ index: true, element: <h1>Positions</h1> }] }],
    { initialEntries: ["/"] },
  );
  render(<RouterProvider router={router} />);
}

describe("theme picker", () => {
  beforeEach(() => {
    localStorage.clear();
    setTheme(DEFAULT_THEME);
  });

  it("should offer both themes and start on wireframe", () => {
    renderLayout();

    expect(screen.getByRole("button", { name: "Wireframe", pressed: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Terminal", pressed: false })).toBeInTheDocument();
    expect(document.documentElement.dataset.theme).toBe("wireframe");
  });

  it("should switch to Terminal and remember it", async () => {
    const user = userEvent.setup();
    renderLayout();

    await user.click(screen.getByRole("button", { name: "Terminal" }));

    expect(screen.getByRole("button", { name: "Terminal", pressed: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Wireframe", pressed: false })).toBeInTheDocument();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("terminal");
    expect(document.documentElement.dataset.theme).toBe("terminal");
  });

  it("should follow a theme another tab stored", () => {
    renderLayout();

    act(() => {
      localStorage.setItem(THEME_STORAGE_KEY, "terminal");
      window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "terminal" }));
    });

    expect(screen.getByRole("button", { name: "Terminal", pressed: true })).toBeInTheDocument();
    expect(document.documentElement.dataset.theme).toBe("terminal");
  });
});

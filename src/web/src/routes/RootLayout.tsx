import { useEffect } from "react";
import { NavLink, Outlet, useNavigation, useRevalidator } from "react-router";

import { useApiKey } from "../api/useApiKey.ts";
import { FreshnessLineView, FreshnessState } from "../shellFreshness.tsx";
import { THEMES } from "../theme.ts";
import { useTheme } from "../useTheme.ts";
import "./RootLayout.css";

// index.html uses this same string so the first paint matches the running app.
export const APP_TITLE = "Wheel Strategy Dashboard";

// The layout every route renders inside: the product name, the tabs, and a pending indicator around the child.
export function RootLayout() {
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const { key, setKey } = useApiKey();
  const { theme, setTheme } = useTheme();
  useEffect(() => {
    document.title = APP_TITLE;
  }, []);
  return (
    <FreshnessState>
      {(line) => (
        <>
          <header className="chrome">
            <p className="brand">{APP_TITLE}</p>
            <nav aria-label="Tabs">
              <NavLink to="/positions">Positions</NavLink>
              <NavLink to="/scanner">Scanner</NavLink>
              <NavLink to="/history">History</NavLink>
              <NavLink to="/backtest">Backtest</NavLink>
            </nav>
            <fieldset className="theme">
              <legend>Theme</legend>
              {THEMES.map((choice) => (
                <button key={choice} type="button" aria-pressed={theme === choice} onClick={() => setTheme(choice)}>
                  {choice === "wireframe" ? "Wireframe" : "Terminal"}
                </button>
              ))}
            </fieldset>
            {key !== null && (
              <button
                type="button"
                className="forget"
                onClick={() => {
                  setKey(null);
                  void revalidator.revalidate();
                }}
              >
                Forget key
              </button>
            )}
            <FreshnessLineView line={line} />
          </header>
          {navigation.state === "loading" && <output>Loading…</output>}
          <Outlet />
        </>
      )}
    </FreshnessState>
  );
}

import { createBrowserRouter, type RouteObject } from "react-router";

import { Backtest, BacktestError, BacktestLoading } from "./routes/Backtest.tsx";
import { backtestAction, backtestLoader } from "./routes/backtestData.ts";
import { History, HistoryError, HistoryLoading } from "./routes/History.tsx";
import { historyAction, historyLoader } from "./routes/historyData.ts";
import { RootErrorBoundary } from "./routes/RootErrorBoundary.tsx";
import { Positions, PositionsLoading } from "./routes/Positions.tsx";
import { positionsAction, positionsLoader } from "./routes/positionsData.ts";
import { OpenPositions } from "./routes/OpenPositions.tsx";
import { RootLayout } from "./routes/RootLayout.tsx";
import { Scanner, ScannerError, ScannerLoading } from "./routes/Scanner.tsx";
import { scannerAction, scannerLoader } from "./routes/scannerData.ts";

// The app's routes (CONVENTIONS.md §3), created once. Every route renders inside RootLayout and under the
// root error boundary (§7); a route that needs data gets a `loader`. nginx serves index.html for any path, so a
// deep link reaches the router. `/` and a path that matches no tab replace the address with `/positions`.
export const routes: RouteObject[] = [
  {
    path: "/",
    Component: RootLayout,
    ErrorBoundary: RootErrorBoundary,
    children: [
      { index: true, Component: OpenPositions },
      {
        path: "scanner",
        Component: Scanner,
        loader: scannerLoader,
        action: scannerAction,
        ErrorBoundary: ScannerError,
        HydrateFallback: ScannerLoading,
      },
      {
        path: "positions",
        Component: Positions,
        loader: positionsLoader,
        action: positionsAction,
        HydrateFallback: PositionsLoading,
      },
      {
        path: "history",
        Component: History,
        loader: historyLoader,
        action: historyAction,
        ErrorBoundary: HistoryError,
        HydrateFallback: HistoryLoading,
      },
      {
        path: "backtest",
        Component: Backtest,
        loader: backtestLoader,
        action: backtestAction,
        ErrorBoundary: BacktestError,
        HydrateFallback: BacktestLoading,
      },
      { path: "*", Component: OpenPositions },
    ],
  },
];

export const router = createBrowserRouter(routes);

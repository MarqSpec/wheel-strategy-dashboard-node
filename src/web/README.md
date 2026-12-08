# web — the dashboard

The Positions, Scanner, History and Backtest tabs, a React + TypeScript (Vite) single-page app. It is the .NET
wheel dashboard's `src/dashboard`, ported with the same calls to the same routes
([`ARCHITECTURE.md`](../../ARCHITECTURE.md) *Dashboard*). It reads and records; it places no order.

```bash
VITE_API_BASE_URL=http://localhost:5081 pnpm --filter web run dev   # http://localhost:5174
pnpm --filter web run lint                                           # oxlint --max-warnings 0
pnpm --filter web run test                                           # Vitest, Testing Library, MSW
pnpm --filter web run build                                          # tsc -b && vite build
```

- `VITE_API_BASE_URL` is public and inlined into the bundle: the API's origin, or empty for the page's own. Never a
  key: the page asks for the API key after a 401 and keeps it in `localStorage`.
- The image is `src/web/Dockerfile`, built from the repository root, served by unprivileged nginx on 8080.
- Tests use synthetic fixtures only (`src/test/`).

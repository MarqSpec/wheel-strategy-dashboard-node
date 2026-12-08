/// <reference types="vite/client" />

// The build-time variables the dashboard reads (CONVENTIONS.md §6). Every one is public: it ships in the
// bundle, so none holds a secret, a key or a token.
interface ImportMetaEnv {
  /** The API's base URL; empty means the dashboard's own origin. */
  readonly VITE_API_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

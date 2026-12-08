import { z } from "zod";

// The parsed VITE_* variables (CONVENTIONS.md §6): read once at startup, so a bad value fails the first
// render loudly rather than a request later.
const Env = z.object({
  VITE_API_BASE_URL: z
    .string()
    .default("")
    .refine((value) => value === "" || /^https?:\/\/[^\s]+[^/]$/.test(value), {
      message: "VITE_API_BASE_URL must be empty or an http(s) URL without a trailing slash.",
    }),
});

const env = Env.parse(import.meta.env);

export const config = {
  /** Prefixed to every API path; empty means the dashboard's own origin. */
  apiBaseUrl: env.VITE_API_BASE_URL,
} as const;

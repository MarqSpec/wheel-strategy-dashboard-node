/** The freshness chip. SIMULATED takes a second class so Terminal can keep that badge readable. */
export function freshnessClass(freshness: string): string {
  return freshness.toUpperCase() === "SIMULATED" ? "badge badge--simulated" : "badge";
}

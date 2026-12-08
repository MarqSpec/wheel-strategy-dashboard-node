import { rateText, rateWidth } from "./scales.ts";

const BAR = 160;

/** Horizontal rates drawn with a d3 scale. Labels are HTML, sized to their text, so a long one is not clipped. */
export function RateChart({ title, rows }: { title: string; rows: readonly { label: string; rate: number }[] }) {
  if (rows.length === 0) {
    return null;
  }
  return (
    <div className="rate-chart-block">
      <svg className="visually-hidden" role="img" aria-label={title}>
        <title>{title}</title>
      </svg>
      <div className="rate-rows">
        {rows.map((row) => {
          // A non-zero rate keeps a hair of ink. The value then sits at that end, inside the gutter
          // the track reserves, so 100% does not run past the column.
          const bar = row.rate > 0 ? Math.max(rateWidth(row.rate, BAR), 1) : 0;
          const percent = rateText(row.rate);
          const fraction = bar / BAR;
          return (
            <div className="rate-row" key={row.label}>
              <span className="rate-label">{row.label}</span>
              <span className="rate-track">
                <svg className="rate-bar" viewBox={`0 0 ${BAR} 12`} preserveAspectRatio="none" aria-hidden="true">
                  <rect x="0" y="0" width={bar} height="12" />
                </svg>
                <span
                  className="rate-value"
                  style={{ left: `calc(${fraction * 100}% - ${fraction} * var(--value-gutter))` }}
                >
                  {percent}
                </span>
              </span>
            </div>
          );
        })}
      </div>
      <p className="visually-hidden">{rows.map((row) => `${row.label} ${rateText(row.rate)}`).join(". ")}</p>
    </div>
  );
}

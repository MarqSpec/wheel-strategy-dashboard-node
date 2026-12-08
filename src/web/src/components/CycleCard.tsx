import { useCallback, useState } from "react";

import type { Cycle, CycleLeg } from "../api/positions.ts";
import { dollars, marketDateTime, marketTime, price } from "../format.ts";
import { CutoffTable } from "./CutoffTable.tsx";
import { legName } from "./legs.ts";
import { LegsTable } from "./LegsTable.tsx";
import { PriceStrip } from "./PriceStrip.tsx";
import { VoidForm } from "./VoidForm.tsx";

// One open cycle (UC-2, FR-8, FR-9): where it was bought, the premium collected, cost basis and breakeven, the
// current price, its price strip with the cutoffs in a table beside it, and the legs recorded by hand. A leg marked
// void stays in the table, flagged and struck through, and counts in none of the figures (FR-8).

function stateText(cycle: Cycle): string {
  const parts: string[] = [];
  if (cycle.sharesHeld > 0) {
    parts.push(`${cycle.sharesHeld} shares held`);
  }
  if (cycle.openOption !== null) {
    parts.push(cycle.openOption.right === "put" ? "put open" : "covered call open");
  } else if (cycle.sharesHeld > 0) {
    parts.push("no call open");
  }
  return parts.join(", ");
}

interface Props {
  cycle: Cycle;
  onEditLeg: (cycle: Cycle, leg: CycleLeg) => void;
}

type Voiding = { what: "leg"; leg: CycleLeg } | { what: "cycle" } | null;

export function CycleCard({ cycle, onEditLeg }: Props) {
  const [voiding, setVoiding] = useState<Voiding>(null);
  const stopVoiding = useCallback(() => setVoiding(null), []);
  const current = cycle.prices.underlying;
  const hits = cycle.cutoffs.filter((c) => c.enabled && c.hit === true).length;
  const headingId = `cycle-${cycle.id}`;

  return (
    <article className="cycle" aria-labelledby={headingId}>
      <h3 id={headingId}>
        {cycle.underlying} · {stateText(cycle)} · rule set {cycle.ruleSet.name}
        {hits > 0 && <span className="hit-count"> · {hits === 1 ? "1 cutoff hit" : `${hits} cutoffs hit`}</span>}
      </h3>
      <p className="cycle-actions">
        <button
          type="button"
          aria-label={`Void the ${cycle.underlying} cycle`}
          onClick={() => setVoiding({ what: "cycle" })}
        >
          Void cycle
        </button>
      </p>

      <dl className="cycle-figures">
        <dt>Entry price</dt>
        <dd>{price(cycle.prices.entry?.value)}</dd>
        <dt>Premium to date</dt>
        <dd>{dollars(cycle.netPremium)}</dd>
        <dt>Cost basis</dt>
        <dd>{cycle.costBasis === null ? "— until assigned" : price(cycle.costBasis)}</dd>
        <dt>Breakeven</dt>
        <dd>{price(cycle.breakeven)}</dd>
        <dt>Current price</dt>
        <dd>
          {current === null
            ? "no price"
            : `${price(current.value)} (${current.freshness.toUpperCase()}, ${marketTime(current.asOf)})`}
        </dd>
        <dt>Linked scan</dt>
        <dd>{cycle.scanCandidate === null ? "none" : marketDateTime(cycle.scanCandidate.quotedAt)}</dd>
      </dl>

      <div className="strip-and-cutoffs">
        <PriceStrip cycle={cycle} />
        <CutoffTable cycle={cycle} />
      </div>

      <LegsTable
        cycle={cycle}
        caption="Legs"
        onVoidLeg={(leg) => setVoiding({ what: "leg", leg })}
        onEditLeg={(leg) => onEditLeg(cycle, leg)}
      />

      {voiding?.what === "leg" && (
        <VoidForm
          key={`leg-${voiding.leg.id}`}
          label={`Void ${legName(voiding.leg)}`}
          intent="void-leg"
          cycleId={cycle.id}
          legId={voiding.leg.id}
          onDone={stopVoiding}
        />
      )}
      {voiding?.what === "cycle" && (
        <VoidForm
          key="cycle"
          label={`Void the ${cycle.underlying} cycle`}
          intent="void-cycle"
          cycleId={cycle.id}
          onDone={stopVoiding}
        />
      )}
    </article>
  );
}

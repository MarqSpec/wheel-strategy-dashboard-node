import { useId, useState, type ReactNode } from "react";

// A figure that shows the inputs it was computed from on hover or focus (FR-19). The inputs say what the figure is,
// never what to do.

export interface Input {
  label: string;
  value: string;
}

export function ScoreInputs({ title, inputs, children }: { title: string; inputs: Input[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const show = () => setOpen(true);
  const hide = () => setOpen(false);
  return (
    <span className="score">
      <button
        type="button"
        className="score-value"
        aria-describedby={open ? id : undefined}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        onKeyDown={(event) => event.key === "Escape" && hide()}
      >
        {children}
      </button>
      {open && (
        <span role="tooltip" id={id} className="score-inputs">
          <strong>{title}</strong>
          <dl>
            {inputs.map((input) => (
              <div key={input.label}>
                <dt>{input.label}</dt>
                <dd>{input.value}</dd>
              </div>
            ))}
          </dl>
        </span>
      )}
    </span>
  );
}

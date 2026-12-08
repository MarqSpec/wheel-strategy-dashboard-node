/** RFC 9457 bodies in the shape the wheel's exception handlers emit. */

export const TYPE_MESSAGE = "The value is not of the type this field takes.";
export const BODY_JSON_MESSAGE = "The request body is not valid JSON.";

// The RFC 9110 section ASP.NET Core's ProblemDetails defaults name as the `type` of each status;
// a status they do not list gets no `type`.
const sections: ReadonlyMap<number, string> = new Map([
  [400, "15.5.1"],
  [401, "15.5.2"],
  [403, "15.5.4"],
  [404, "15.5.5"],
  [405, "15.5.6"],
  [406, "15.5.7"],
  [408, "15.5.9"],
  [409, "15.5.10"],
  [412, "15.5.13"],
  [415, "15.5.16"],
  [422, "15.5.21"],
  [426, "15.5.22"],
  [500, "15.6.1"],
  [502, "15.6.3"],
  [503, "15.6.4"],
  [504, "15.6.5"],
]);

/** The `type` of a problem with this status, or undefined when ASP.NET Core's defaults name none. */
export function problemType(status: number): string | undefined {
  const section = sections.get(status);
  return section === undefined ? undefined : `https://tools.ietf.org/html/rfc9110#section-${section}`;
}

export function validationProblem(errors: Record<string, readonly string[]>): Record<string, unknown> {
  return {
    type: problemType(400),
    title: "Validation",
    status: 400,
    detail: "Validation: correct the fields named and send it again.",
    errors,
  };
}

export function serverProblem(): Record<string, unknown> {
  return {
    type: problemType(500),
    title: "Error",
    status: 500,
    detail: "Error: the request failed; retry later.",
  };
}

export function notFoundProblem(detail: string): Record<string, unknown> {
  return { type: problemType(404), title: "NotFound", status: 404, detail };
}

/** A refusal the error handler turns into a problem body, including a broken JSON body. */
export class HttpProblem extends Error {
  readonly statusCode: number;
  readonly payload: Record<string, unknown>;

  constructor(statusCode: number, payload: Record<string, unknown>) {
    super(typeof payload["detail"] === "string" ? payload["detail"] : "problem");
    this.name = "HttpProblem";
    this.statusCode = statusCode;
    this.payload = payload;
  }
}

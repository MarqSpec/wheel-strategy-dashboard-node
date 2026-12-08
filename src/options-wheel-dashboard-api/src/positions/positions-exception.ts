/** Why a positions request was refused. */
export const PositionsFailure = {
  validation: "validation",
  notFound: "notFound",
} as const;

export type PositionsFailure = (typeof PositionsFailure)[keyof typeof PositionsFailure];

/**
 * A positions request refused for a reason the caller can act on. Validation carries the field
 * sentences. Not found names what is missing. Nothing here is mounted on a route yet.
 */
export class PositionsException extends Error {
  readonly failure: PositionsFailure;
  readonly errors: Readonly<Record<string, readonly string[]>>;

  private constructor(failure: PositionsFailure, message: string, errors: Readonly<Record<string, readonly string[]>>) {
    super(message);
    this.name = "PositionsException";
    this.failure = failure;
    this.errors = errors;
  }

  /** A refusal of one field, or of every field named in the map. */
  static validation(field: string, message: string): PositionsException;
  static validation(errors: Readonly<Record<string, readonly string[]>>): PositionsException;
  static validation(
    fieldOrErrors: string | Readonly<Record<string, readonly string[]>>,
    message?: string,
  ): PositionsException {
    if (typeof fieldOrErrors === "string") {
      return new PositionsException(PositionsFailure.validation, "Validation: the request has errors.", {
        [fieldOrErrors]: [message ?? ""],
      });
    }
    const errors: Record<string, readonly string[]> = {};
    for (const [field, messages] of Object.entries(fieldOrErrors)) {
      errors[field] = [...messages];
    }
    return new PositionsException(PositionsFailure.validation, "Validation: the request has errors.", errors);
  }

  /** A refusal because `what` does not exist. */
  static notFound(what: string): PositionsException {
    return new PositionsException(PositionsFailure.notFound, `NotFound: ${what}`, {});
  }
}

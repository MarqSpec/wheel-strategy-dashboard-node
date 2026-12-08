import { type FastifyInstance } from "fastify";

/** A body past the limit; the route refuses it under `body`. */
export const tooLarge = Symbol("body too large");

const integerToken = /^[+-]?\d+$/;
const maxLong = 9223372036854775807n;

/**
 * Reads every body in `scope` as text whatever its content type, as the wheel's scanner and backtest routes do: they
 * take the `HttpRequest` and parse the document themselves. The wheel refuses a declared length above `maxChars`, then
 * counts the characters it reads and refuses one past `maxChars`. The body is read as UTF-8 only, and a byte order mark
 * is kept as a character: the document's own parse ignores one leading mark (the .NET version's D-25), so a UTF-16 body
 * is not text the parse can read. A body past the limit reads as `tooLarge`, and the longest one that can still decode
 * to `maxChars + 1` characters is the most that is buffered.
 */
export function addTextBodyParser(scope: FastifyInstance, maxChars: number): void {
  const maxBytes = (maxChars + 1) * 4;
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser("*", (request, payload, done) => {
    const declared = Number(request.headers["content-length"]);
    const chunks: Buffer[] = [];
    let size = 0;
    let over = Number.isFinite(declared) && declared > maxChars;
    let finished = false;
    const finish = (value: unknown): void => {
      if (!finished) {
        finished = true;
        done(null, value);
      }
    };
    if (over) {
      payload.resume();
      finish(tooLarge);
      return;
    }
    payload.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        over = true;
        finish(tooLarge);
      } else if (!over) {
        chunks.push(chunk);
      }
    });
    payload.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      finish(over || text.length > maxChars ? tooLarge : text);
    });
    payload.on("error", (error) => {
      if (!finished) {
        finished = true;
        done(error, undefined);
      }
    });
  });
}

/** A route value `long.TryParse` accepts (`+5`, `05`, ` 5`), as canonical text; undefined when it is not a long. */
export function routeLong(token: string): string | undefined {
  const trimmed = token.trim();
  if (!integerToken.test(trimmed)) {
    return undefined;
  }
  const value = BigInt(trimmed);
  return value > maxLong || value < -maxLong - 1n ? undefined : value.toString();
}

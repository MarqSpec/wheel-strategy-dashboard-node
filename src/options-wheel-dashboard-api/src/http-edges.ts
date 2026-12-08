import { parse } from "node:querystring";

import { type FastifyReply, type FastifyRequest } from "fastify";

/**
 * What the wheel's ASP.NET Core host answers at the edges of its routes, where no endpoint of its own runs: a path no
 * route has, a method a route does not take, a body larger than Kestrel reads, a CORS preflight, and the case of a path
 * or a query name. Each is answered here as the wheel answers it, so a caller sees the same status, headers and body
 * from both stacks (ARCHITECTURE.md *HTTP edges*).
 */

/** Kestrel's default `MaxRequestBodySize`: a body declared longer is refused with an empty 413 before it is read. */
export const kestrelMaxBodyBytes = 30_000_000;

/** The methods and headers the dashboard's CORS policy allows, written as ASP.NET Core writes them: no spaces. */
export const corsMethods = "GET,POST,PUT";
export const corsHeaders = "X-Api-Key,Content-Type,X-Correlation-Id";

interface Template {
  readonly method: string;
  readonly segments: readonly string[];
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** A request path as routing sees it: no query, and one trailing slash ignored, as both stacks ignore it. */
function segmentsOf(url: string): string[] {
  const query = url.indexOf("?");
  let path = query === -1 ? url : url.slice(0, query);
  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }
  return path.split("/").map(decoded);
}

/**
 * Every route the API serves, by method and path template, so a request no route matched can be told apart: a path
 * some route has, under another method, is the wheel's 405; any other is its 404. As ASP.NET Core's method policy
 * does, a template matches by its literal segments, whatever their case, and a parameter matches any one segment:
 * the `{cycleId:long}` constraint is not applied, so `DELETE /api/positions/cycles/abc` is a 405 too.
 */
export class RouteTemplates {
  private readonly templates: Template[] = [];

  add(method: string | readonly string[], url: string): void {
    for (const each of typeof method === "string" ? [method] : method) {
      this.templates.push({ method: each.toUpperCase(), segments: segmentsOf(url) });
    }
  }

  /** The methods some route takes at this path, sorted as ASP.NET Core sorts its `Allow` header; empty when none. */
  allowed(url: string): string[] {
    const path = segmentsOf(url);
    const methods = new Set<string>();
    for (const template of this.templates) {
      if (matches(template.segments, path)) {
        methods.add(template.method);
      }
    }
    return [...methods].sort();
  }
}

function matches(template: readonly string[], path: readonly string[]): boolean {
  if (template.length !== path.length) {
    return false;
  }
  return template.every((segment, index) => {
    const actual = path[index] ?? "";
    return segment.startsWith(":") ? actual.length > 0 : segment.toLowerCase() === actual.toLowerCase();
  });
}

/**
 * Answers a request no route matched, as the wheel does: an empty 405 naming the methods the path takes in `Allow`
 * when some route has the path, and an empty 404 otherwise. Neither carries a body or a content type: the wheel
 * writes a problem only for its 415 there.
 */
export function answerUnmatched(templates: RouteTemplates, request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const allow = templates.allowed(request.raw.url ?? request.url);
  if (allow.length > 0) {
    return reply.code(405).header("allow", allow.join(", ")).send();
  }
  return reply.code(404).send();
}

/**
 * The query string with every name lower-cased, so `?TICKER=SPY` reads as `?ticker=SPY`: ASP.NET Core binds a query
 * value to its parameter whatever the case of the name. Every name the routes read is lower case, and a name given
 * twice, in any case, is an array, which each route refuses as a value given twice.
 */
export function caseInsensitiveQuery(text: string): Record<string, string | string[]> {
  const folded: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(parse(text))) {
    if (value === undefined) {
      continue;
    }
    const key = name.toLowerCase();
    const previous = folded[key];
    const values = typeof value === "string" ? [value] : value;
    if (previous === undefined) {
      folded[key] = values.length === 1 ? (values[0] ?? "") : values;
    } else {
      folded[key] = [...(typeof previous === "string" ? [previous] : previous), ...values];
    }
  }
  return folded;
}

/** True for a CORS preflight: an `OPTIONS` that names an `Origin` and the method it asks to send. */
export function isPreflight(request: FastifyRequest): boolean {
  return (
    request.method === "OPTIONS" &&
    typeof request.headers.origin === "string" &&
    request.headers.origin.length > 0 &&
    typeof request.headers["access-control-request-method"] === "string"
  );
}

/**
 * Answers a CORS preflight as ASP.NET Core's CORS middleware does, for any path, before the key or the keyless write
 * guard is checked: a 204 that names the policy's methods and headers when the origin is one it allows, and a bare
 * 204 otherwise, which the browser reads as a refusal.
 */
export function answerPreflight(
  origins: readonly string[],
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  const origin = request.headers.origin ?? "";
  // Another origin gets no CORS header at all: @fastify/cors sets none for an origin it does not allow.
  if (origins.includes(origin)) {
    void reply
      .header("access-control-allow-headers", corsHeaders)
      .header("access-control-allow-methods", corsMethods)
      .header("access-control-allow-origin", origin);
  }
  return reply.code(204).send();
}

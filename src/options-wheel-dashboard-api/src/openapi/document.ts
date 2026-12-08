import { type FastifyInstance } from "fastify";

import { componentSchemas } from "./components.js";
import { operations } from "./operations.js";
import { type JsonSchema, type Operation, tagNames } from "./schema.js";

/** Where the document is served, as the wheel's `MapOpenApi()` serves it. */
export const openApiPath = "/openapi/v1.json";

function operationObject(operation: Operation): JsonSchema {
  const responses: Record<string, JsonSchema> = {};
  for (const [status, response] of Object.entries(operation.responses)) {
    responses[status] = {
      description: response.description,
      content: { [response.mediaType]: { schema: response.schema } },
    };
  }
  return {
    tags: [operation.tag],
    summary: operation.summary,
    description: operation.description,
    operationId: operation.operationId,
    ...(operation.parameters === undefined ? {} : { parameters: operation.parameters }),
    ...(operation.body === undefined
      ? {}
      : {
          requestBody: {
            content: { "application/json": { schema: operation.body.schema } },
            ...(operation.body.required ? { required: true } : {}),
          },
        }),
    responses,
  };
}

/**
 * The API's OpenAPI 3.1 document: every route it serves (operations.ts) and every body those routes read or write
 * (components.ts). `serverUrl` is where the request reached the API, as the wheel's document names it.
 */
export function openApiDocument(serverUrl: string): JsonSchema {
  const paths: Record<string, Record<string, JsonSchema>> = {};
  for (const operation of operations) {
    const methods = (paths[operation.path] ??= {});
    methods[operation.method] = operationObject(operation);
  }
  return {
    openapi: "3.1.1",
    info: { title: "options-wheel-dashboard-api | v1", version: "1.0.0" },
    servers: [{ url: serverUrl }],
    paths,
    components: { schemas: componentSchemas },
    tags: tagNames.map((name) => ({ name })),
  };
}

/**
 * Serves the document at /openapi/v1.json. app.ts mounts it in Development only, as the wheel maps it, and behind
 * the same Host check and key as every other route but /metrics.
 * reference: ARCHITECTURE.md *HTTP edges*
 */
export function registerOpenApi(app: FastifyInstance): void {
  // The body does not change while the process runs, but its server does with the Host the request named.
  app.get(openApiPath, async (request, reply) => {
    const document = openApiDocument(`${request.protocol}://${request.host}/`);
    // The wheel writes `application/json;charset=utf-8`, without the space Fastify puts after the semicolon.
    await reply.type("application/json;charset=utf-8").send(JSON.stringify(document));
  });
}

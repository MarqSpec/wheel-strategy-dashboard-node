import { setupServer } from "msw/node";

/** The MSW server the unit tests share; each test adds the handlers it needs. */
export const server = setupServer();

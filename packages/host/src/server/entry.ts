import {
  createServerEntry as createStartServerEntry,
  createStartHandler,
  defaultStreamHandler,
} from "@tanstack/react-start/server";
import { configureServerHost, type ServerHost } from "./host.ts";

/**
 * The default export of the customer's `src/server.ts`. It records the server
 * composition before TanStack Start handles any request.
 */
export function createServerEntry(host: ServerHost) {
  configureServerHost(host);
  return createStartServerEntry({
    fetch: createStartHandler(defaultStreamHandler),
  });
}

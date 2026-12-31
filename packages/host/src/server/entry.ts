import {
  createServerEntry as createStartServerEntry,
  createStartHandler,
  defaultStreamHandler,
} from "@tanstack/react-start/server";
import { configureServerHost, type ServerHost } from "./host.ts";
import { applyHostFrameSrcCsp } from "./ui-plugins.ts";
import { getWorkspace } from "./workspace.ts";

export { applyHostFrameSrcCsp };

/**
 * The default export of the customer's `src/server.ts`. It records the server
 * composition before TanStack Start handles any request.
 */
export function createServerEntry(host: ServerHost) {
  configureServerHost(host);
  const handler = createStartHandler(defaultStreamHandler);
  return createStartServerEntry({
    fetch: async (request) => {
      const response = await handler(request);
      let configuredBaseUrl: string | undefined;
      try {
        configuredBaseUrl = getWorkspace()?.config.baseURL;
      } catch {
        configuredBaseUrl = undefined;
      }
      return applyHostFrameSrcCsp(request, response, { configuredBaseUrl });
    },
  });
}

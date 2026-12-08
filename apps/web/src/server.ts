// TanStack Start server entry: records the server composition before any request.
import { createServerEntry } from "@owneverything/host/server-entry";
import { serverHost } from "./server/workspace.ts";

export default createServerEntry(serverHost);

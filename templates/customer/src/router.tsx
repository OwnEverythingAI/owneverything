import { createHostRouter } from "@owneverything/host/web";
import { routeTree } from "./routeTree.gen.ts";
import { webHost } from "./composition/web.ts";

export function getRouter() {
  return createHostRouter(routeTree, webHost);
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}

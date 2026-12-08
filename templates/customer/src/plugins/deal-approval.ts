import { z } from "zod";
import { DealPatchFields } from "@owneverything/contracts";
import {
  ActionError,
  type ServerPlugin,
  type ActionOverride,
} from "@owneverything/core";

/**
 * Example customer policy: a deal cannot be marked won until it is approved.
 * It adds a typed field and wraps two named CRM actions. It imports only the
 * public plugin API, never CRM's implementation.
 */
export const dealApproval: ServerPlugin = {
  manifest: {
    name: "deal-approval",
    version: "1.0.0",
    // The plugin API range this plugin was written and tested against.
    apiVersion: "^0.5.0",
    permissions: ["deal:write"],
    entities: [],
    actions: [],
    publishes: [],
    subscribes: [],
  },
  install({ actions, attributes }) {
    attributes.register("deal-approval", "deal", "approved", z.boolean());
    const handler: ActionOverride["handler"] = async (
      input,
      _context,
      next,
    ) => {
      // The runtime already validated the action input. Read the shared field schema.
      const deal = DealPatchFields.parse(
        Object.fromEntries(
          Object.entries(input as Record<string, unknown>).filter(
            ([key]) => key !== "id" && key !== "expectedVersion",
          ),
        ),
      );
      if (
        (deal.stage === "won" || deal.stageKey === "won") &&
        deal.attributes?.["deal-approval.approved"] !== true
      )
        throw new ActionError(
          "INVALID_INPUT",
          "Approve the deal before marking it won",
        );
      return next();
    };
    actions.override({
      plugin: "deal-approval",
      action: "crm.deal.create",
      handler,
    });
    actions.override({
      plugin: "deal-approval",
      action: "crm.deal.update",
      handler,
    });
  },
};

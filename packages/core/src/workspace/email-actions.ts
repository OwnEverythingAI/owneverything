import type { ActionRegistry } from "../actions/registry.ts";
import type { EventBus } from "../events/bus.ts";
import { registerBarrierActions } from "../email/barrier.ts";
import { registerSenderActions } from "../email/senders.ts";
import { registerSuppressionActions } from "../email/suppressions.ts";

export function registerWorkspaceEmailActions(
  actions: ActionRegistry,
  bus: EventBus,
): void {
  registerSuppressionActions(actions, bus);
  registerBarrierActions(actions, bus);
  registerSenderActions(actions, bus);
}

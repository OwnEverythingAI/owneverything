import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ServerPlugin } from "@owneverything/core";
import { registerDoiActionsAndWorker } from "./doi.ts";
import { registerFormActions } from "./forms.ts";
import { manifest } from "./index.ts";
import { migrateCapture } from "./migrate.ts";
import {
  registerSubmissionActions,
  syncSubmissionToCrmAndProjects,
} from "./submissions.ts";

export {
  CAPTURE_CRM_INGEST_SERVICE,
  CAPTURE_DOI_WORKER_SERVICE,
  CAPTURE_PUBLIC_CONFIRM_SERVICE,
  CAPTURE_PUBLIC_FORM_SERVICE,
  captureEvents,
  events,
  manifest,
} from "./index.ts";
export { migrateCapture } from "./migrate.ts";

export type CaptureRolePermissions = Readonly<
  Record<string, readonly string[]>
>;

export interface CapturePluginOptions {
  rolePermissions?: CaptureRolePermissions;
  tokenSecret?: string | undefined;
  publicBaseUrl?: string | undefined;
}

const SubmissionEventPayload = z.object({
  submissionId: z.uuid(),
});

export function createCaptureServerPlugin(
  options: CapturePluginOptions = {},
): ServerPlugin {
  return {
    manifest,
    migrate: migrateCapture,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install({ actions, bus, execute, ports, workers }) {
      registerFormActions({ actions, bus });
      registerSubmissionActions({
        actions,
        bus,
        execute,
        ports,
        tokenSecret: options.tokenSecret,
      });
      registerDoiActionsAndWorker({
        actions,
        ports,
        workers,
        tokenSecret: options.tokenSecret,
        publicBaseUrl: options.publicBaseUrl,
      });

      const handleSubmissionEligible = async (event: {
        organizationId: string;
        payload: unknown;
      }) => {
        const parsed = SubmissionEventPayload.safeParse(event.payload);
        if (!parsed.success) return;
        await syncSubmissionToCrmAndProjects({
          organizationId: event.organizationId,
          submissionId: parsed.data.submissionId,
          execute,
        });
      };

      bus.subscribe("capture.submission.received", handleSubmissionEligible);
      bus.subscribe("capture.submission.confirmed", handleSubmissionEligible);
    },
  };
}

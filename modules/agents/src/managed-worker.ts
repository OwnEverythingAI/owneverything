import { z } from "zod";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  AnthropicManagedAgentProviderPort,
  GoogleManagedAgentProviderPort,
  OllamaManagedAgentProviderPort,
  OpenAICompatibleManagedAgentProviderPort,
  OpenAIManagedAgentProviderPort,
} from "@owneverything/contracts";
import type {
  ActionRuntime,
  Db,
  PortRegistry,
  Principal,
} from "@owneverything/core";
import { connections } from "./schema.ts";
import { credentialKey, openCredential } from "./credentials.ts";
import { ValidationClaim } from "./managed-actions.ts";

/**
 * One bounded provider validation operation, outside transactions. Run on the host worker.
 */
export async function runManagedAgentOnce(
  platform: { runtime: ActionRuntime; db: Db; ports: PortRegistry },
  organizationId: string,
  encryptionKey?: string,
  workerId = "agents.worker",
): Promise<boolean> {
  const key = encryptionKey ? credentialKey(encryptionKey) : undefined,
    principal: Principal = {
      organizationId,
      actor: { kind: "service", id: "agents.worker" },
      permissions: ["agents:run"],
    };
  const call = (name: string, input: unknown) =>
    platform.runtime.execute(
      name,
      input,
      principal,
      `agents:managed:${randomUUID()}`,
    );
  const pending = z
    .object({
      validation: z.boolean(),
      heartbeat: z.boolean(),
    })
    .parse(
      await platform.runtime.execute("agents.managed.pending", {}, principal),
    );
  if (pending.heartbeat) await call("agents.managed.heartbeat", { workerId });
  const adapter = (provider: string) =>
    provider === "anthropic"
      ? platform.ports.get(AnthropicManagedAgentProviderPort)
      : provider === "openai"
        ? platform.ports.get(OpenAIManagedAgentProviderPort)
        : provider === "google"
          ? platform.ports.get(GoogleManagedAgentProviderPort)
          : provider === "openai_compatible"
            ? platform.ports.get(OpenAICompatibleManagedAgentProviderPort)
            : platform.ports.get(OllamaManagedAgentProviderPort);
  const credential = async (
    id: string,
    version: number,
    status: string,
    allowKeyless: boolean,
  ) => {
    const [row] = await platform.db
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.organizationId, organizationId),
          eq(connections.id, id),
          eq(connections.version, version),
          eq(connections.status, status as "validated" | "checking"),
        ),
      );
    if (!row) throw new Error("Agent connection unavailable");
    if (!row.encryptedKey) {
      if (allowKeyless) return null;
      throw new Error("Agent credential unavailable");
    }
    if (!key) throw new Error("Encryption key unavailable");
    return openCredential(row.encryptedKey, key, organizationId, id, version);
  };
  const validation = pending.validation
    ? ValidationClaim.or(z.literal(false)).parse(
        await call("agents.managed.validationClaim", {}),
      )
    : false;
  if (!validation) return false;
  let valid = false;
  try {
    const provider = adapter(validation.provider);
    if (provider) {
      const allowKeyless =
        validation.provider === "ollama" ||
        validation.provider === "openai_compatible";
      const apiKey = await credential(
        validation.id,
        validation.version,
        "checking",
        allowKeyless,
      );
      await Promise.all(
        validation.models.map((model) =>
          provider.validate({
            ...(apiKey ? { apiKey } : {}),
            ...(validation.baseUrl ? { baseUrl: validation.baseUrl } : {}),
            model,
          }),
        ),
      );
      valid = true;
    }
  } catch {
    /* Provider errors can contain secrets or source data; discard them. */
  }
  await call("agents.managed.validationFinish", {
    id: validation.id,
    version: validation.version,
    leaseToken: validation.leaseToken,
    valid,
  });
  return true;
}

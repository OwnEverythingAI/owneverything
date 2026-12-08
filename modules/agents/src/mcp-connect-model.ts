export interface McpAccessPreset {
  id: "crm-memory" | "workspace-operator" | "read-only";
  label: string;
  description: string;
  permissions: readonly string[];
}

export const MCP_ACCESS_PRESETS: readonly McpAccessPreset[] = [
  {
    id: "crm-memory",
    label: "CRM + Shared Memory",
    description:
      "Read and update companies, contacts, deals, and shared business memory.",
    permissions: [
      "customer:read",
      "customer:write",
      "person:read",
      "person:write",
      "deal:read",
      "deal:write",
      "activity:read",
      "memory:read",
      "memory:write",
    ],
  },
  {
    id: "workspace-operator",
    label: "Full Workspace Operator",
    description:
      "CRM, Memory, Projects, Support, Documents, Messaging, and Inbox (external sends still pause in Approvals).",
    permissions: [
      "customer:read",
      "customer:write",
      "person:read",
      "person:write",
      "deal:read",
      "deal:write",
      "activity:read",
      "memory:read",
      "memory:write",
      "project:read",
      "project:write",
      "support:read",
      "support:write",
      "documents:read",
      "documents:write",
      "messaging:read",
      "messaging:write",
      "inbox:read",
      "inbox:write",
      "inbox:send",
    ],
  },
  {
    id: "read-only",
    label: "Read-Only Analyst",
    description:
      "Read workspace records across enabled apps with zero write permissions.",
    permissions: [
      "customer:read",
      "person:read",
      "deal:read",
      "activity:read",
      "memory:read",
      "project:read",
      "support:read",
      "documents:read",
      "messaging:read",
      "inbox:read",
    ],
  },
];

export const MCP_MEMORY_INTERVIEW_PROMPT =
  "Interview me one question at a time about our business, offerings, pricing, target customers, voice/guardrails, and priorities. As we confirm each answer, save it as a structured fact, decision, or playbook in OwnEverything shared memory.";

export function slugifyClientName(name: string): string {
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 52);
  return clean.length >= 2 ? clean : "ai-assistant";
}

export function allocateUniqueAgentId(
  name: string,
  existingIds: ReadonlySet<string>,
): string {
  const base = slugifyClientName(name);
  const first = `agent:${base}`;
  if (!existingIds.has(first)) return first;
  for (let i = 2; i < 100; i++) {
    const candidate = `agent:${base.slice(0, 56)}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `agent:${base.slice(0, 48)}-${Date.now().toString(36).slice(-6)}`;
}

export function buildMcpClientConfig(mcpUrl: string, token: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        owneverything: {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  );
}

export function resolvePresetPermissions(
  presetId: McpAccessPreset["id"],
  heldPermissions: readonly string[],
): string[] {
  const preset =
    MCP_ACCESS_PRESETS.find((item) => item.id === presetId) ??
    MCP_ACCESS_PRESETS[0]!;
  const held = new Set(heldPermissions);
  return preset.permissions.filter((perm) => held.has(perm));
}

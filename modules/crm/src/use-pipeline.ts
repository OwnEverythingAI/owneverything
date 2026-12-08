import { useEffect, useState } from "react";
import type { z } from "zod";
import { CrmPipelineState } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";

export type Pipeline = z.infer<typeof CrmPipelineState>["pipeline"];
export type PipelineStage = Pipeline["stages"][number];
/** Shown until the server answers; matches the hard-coded default. */
export const fallbackPipeline: Pipeline = {
  stages: [
    { key: "discovery", label: "Discovery", probability: 10, category: "open" },
    { key: "qualified", label: "Qualified", probability: 25, category: "open" },
    { key: "proposal", label: "Proposal", probability: 50, category: "open" },
    { key: "negotiation", label: "Negotiation", probability: 75, category: "open" },
    { key: "won", label: "Won", probability: 100, category: "won" },
    { key: "lost", label: "Lost", probability: 0, category: "lost" },
  ],
};
const legacy = ["discovery", "qualified", "proposal", "negotiation", "won", "lost"];
/** The compatibility `stage` value that must accompany a `stageKey` (ADR 0047). */
export const familyOf = (key: string) => (legacy.includes(key) ? key : "discovery");

const openTones = ["gray", "blue", "purple", "amber"] as const;
/**
 * A stable colour name for a stage's dot: won is green, lost is red, and open
 * stages step through a short scale in pipeline order.
 */
export function stageTone(pipeline: Pipeline, key: string): string {
  const stage = pipeline.stages.find((entry) => entry.key === key);
  if (!stage) return "gray";
  if (stage.category === "won") return "green";
  if (stage.category === "lost") return "red";
  const open = pipeline.stages.filter((entry) => entry.category === "open");
  const index = open.findIndex((entry) => entry.key === key);
  const step = open.length <= 1 ? 0 : Math.round((index / (open.length - 1)) * (openTones.length - 1));
  return openTones[step] ?? "gray";
}

export function usePipeline(actions: ActionClient | undefined, revision = 0) {
  const [pipeline, setPipeline] = useState<Pipeline>(fallbackPipeline);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!actions?.permissions.includes("deal:read")) return;
    let cancelled = false;
    void actions
      .execute("crm.pipeline.get", {})
      .then((value) => {
        if (!cancelled) {
          setPipeline(CrmPipelineState.parse(value).pipeline);
          setLoaded(true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);
  const label = (key: string) =>
    pipeline.stages.find((stage) => stage.key === key)?.label ?? key;
  return { pipeline, loaded, label };
}

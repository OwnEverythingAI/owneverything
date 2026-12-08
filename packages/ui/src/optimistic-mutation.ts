import {
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useRef } from "react";

export function createIdempotencyKey(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  const hex = () =>
    Math.floor((1 + Math.random()) * 0x10000)
      .toString(16)
      .slice(1);
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-${((8 + Math.floor(Math.random() * 4)).toString(16))}${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

const CONFLICT_ERROR_PATTERN = /\b409\b|conflict|refresh/i;

export function isConflictError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return typeof error === "string" && CONFLICT_ERROR_PATTERN.test(error);
  }
  const record = error as Record<string, unknown>;
  if (record["status"] === 409) return true;
  if (record["code"] === "CONFLICT") return true;
  if (
    typeof record["message"] === "string" &&
    CONFLICT_ERROR_PATTERN.test(record["message"])
  ) {
    return true;
  }
  return false;
}

function stableFingerprint(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableFingerprint(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableFingerprint(record[key])}`)
    .join(",")}}`;
}

export interface OptimisticMutationOptions<
  TInput,
  TResult,
  TSnapshot = unknown,
> {
  mutationKey?: readonly unknown[];
  mutationFn: (
    input: TInput,
    context: { idempotencyKey: string },
  ) => Promise<TResult>;
  queryKey?: readonly unknown[];
  onOptimisticUpdate?: (
    queryClient: QueryClient,
    input: TInput,
  ) => TSnapshot | Promise<TSnapshot>;
  onConflict?: (error: unknown, input: TInput) => void;
  onSuccess?: (result: TResult, input: TInput) => void | Promise<void>;
  onError?: (error: unknown, input: TInput) => void | Promise<void>;
}

interface OptimisticContext<TSnapshot> {
  hasPrevious: boolean;
  previousData: unknown;
  snapshot: TSnapshot | undefined;
}

export function useOptimisticMutation<
  TInput,
  TResult,
  TSnapshot = unknown,
>({
  mutationKey,
  mutationFn,
  queryKey,
  onOptimisticUpdate,
  onConflict,
  onSuccess,
  onError,
}: OptimisticMutationOptions<TInput, TResult, TSnapshot>) {
  const queryClient = useQueryClient();
  const attemptRef = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );

  function keyForInput(input: TInput): string {
    const fingerprint = stableFingerprint(input);
    if (!attemptRef.current || attemptRef.current.fingerprint !== fingerprint) {
      attemptRef.current = { fingerprint, key: createIdempotencyKey() };
    }
    return attemptRef.current.key;
  }

  return useMutation<TResult, unknown, TInput, OptimisticContext<TSnapshot>>({
    ...(mutationKey ? { mutationKey } : {}),
    mutationFn: async (input) => {
      const idempotencyKey = keyForInput(input);
      return mutationFn(input, { idempotencyKey });
    },
    onMutate: async (input) => {
      let hasPrevious = false;
      let previousData: unknown;
      if (queryKey) {
        await queryClient.cancelQueries({ queryKey });
        previousData = queryClient.getQueryData(queryKey);
        hasPrevious = previousData !== undefined;
      }
      const snapshot = onOptimisticUpdate
        ? await onOptimisticUpdate(queryClient, input)
        : undefined;
      return { hasPrevious, previousData, snapshot };
    },
    onError: async (error, input, context) => {
      if (queryKey && context?.hasPrevious) {
        queryClient.setQueryData(queryKey, context.previousData);
      }
      if (isConflictError(error)) {
        onConflict?.(error, input);
      }
      await onError?.(error, input);
    },
    onSuccess: async (result, input) => {
      attemptRef.current = null;
      await onSuccess?.(result, input);
    },
    onSettled: async () => {
      if (queryKey) {
        await queryClient.invalidateQueries({ queryKey });
      }
    },
  });
}

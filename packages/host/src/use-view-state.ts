import { useCallback, useMemo } from "react";
import {
  defaultStringifySearch,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { readViewState, replaceViewState } from "./view-state.ts";

export function useViewState(module: string) {
  const router = useRouter();
  const selected = useRouterState({
    select: (state): { value: unknown } => ({
      value: state.location.search[`view.${module}`],
    }),
  });
  const value = useMemo(() => readViewState(selected.value), [selected.value]);
  const replace = useCallback(
    (next: Readonly<Record<string, unknown>>) => {
      const current = router.state.location;
      const search = replaceViewState(current.search, module, next);
      const stringify =
        router.options.stringifySearch ?? defaultStringifySearch;
      void router.navigate({
        href:
          current.pathname +
          stringify(search) +
          (current.hash ? `#${current.hash.replace(/^#/, "")}` : ""),
        replace: true,
      });
    },
    [module, router],
  );
  return useMemo(() => ({ value, replace }), [value, replace]);
}

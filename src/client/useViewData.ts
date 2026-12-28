import { useCallback, useEffect, useRef, useState } from 'react';
import { commitWithMotion } from './motion.js';

type ViewData<T> = { data: T | null; loading: boolean; error: string | null };

export function useViewData<T>(read: () => Promise<T>, active: boolean, onError?: (message: string) => void) {
  const [state, setState] = useState<ViewData<T>>({ data: null, loading: false, error: null });
  const request = useRef(0);
  const load = useCallback(async () => {
    const version = ++request.current;
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      const data = await read();
      if (version !== request.current) return;
      commitWithMotion(() => {
        if (version === request.current) setState({ data, loading: false, error: null });
      });
    } catch (error) {
      if (version !== request.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setState((current) => ({ ...current, loading: false, error: message }));
      onError?.(message);
    }
  }, [read, onError]);

  // Keep cached data on failure and let the user retry explicitly.
  useEffect(() => {
    if (active && state.data === null && !state.loading && !state.error) void load();
  }, [active, state, load]);

  return [state, load] as const;
}

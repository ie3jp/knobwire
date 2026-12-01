import { errText } from "./api.svelte";
import { latestWins } from "./order";

/**
 * Reactive polled resource. Call inside a component; stops when the component is destroyed.
 * Requests can overlap (interval + refresh()). Only a response newer than the one shown is used,
 * so a slow old GET cannot put back a value that a later refresh (e.g. after Apply) already
 * showed (review 2026-11-28 #20).
 */
export function poll<T>(fn: () => Promise<T>, ms: number) {
  // the failure is kept as is and turned into text when read, so it follows a language switch
  const s = $state({ data: null as T | null, failure: null as unknown, loading: true });
  const gate = latestWins();
  const run = async () => {
    const seq = gate.begin();
    try {
      const d = await fn();
      if (!gate.accept(seq)) return;
      s.data = d;
      s.failure = null;
    } catch (e) {
      if (!gate.accept(seq)) return;
      s.failure = e;
    } finally {
      s.loading = false;
    }
  };
  $effect(() => {
    void run();
    if (ms <= 0) return;
    const t = setInterval(run, ms);
    return () => clearInterval(t);
  });
  return {
    get data() {
      return s.data;
    },
    get error() {
      return s.failure === null ? "" : errText(s.failure);
    },
    get loading() {
      return s.loading;
    },
    refresh: run,
  };
}

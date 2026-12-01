/** Orders overlapping requests: accept(seq) is false for a response older than one already used. */
export function latestWins() {
  let started = 0;
  let shown = 0;
  return {
    begin: () => ++started,
    accept(seq: number): boolean {
      if (seq < shown) return false;
      shown = seq;
      return true;
    },
  };
}

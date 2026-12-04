// node:fs: the in-browser Hub keeps every database in memory, so nothing touches files.
export const existsSync = (): boolean => false;
export const chmodSync = (): void => {};
export const openSync = (): number => 0;
export const closeSync = (): void => {};
export default { existsSync, chmodSync, openSync, closeSync };

// @hono/node-server/conninfo: no socket in the browser, so no remote address (never "localhost").
export const getConnInfo = () => ({ remote: {} });

/** Minimal hash router: #/path?query. */
function parse() {
  const raw = location.hash.slice(1) || "/";
  const [path = "/", q = ""] = raw.split("?");
  return { path, query: new URLSearchParams(q) };
}

export const route = $state(parse());
window.addEventListener("hashchange", () => Object.assign(route, parse()));

export const go = (to: string) => (location.hash = to);

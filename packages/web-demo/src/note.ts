/** The page footer: says what is simulated and links to the source. It follows the content and covers nothing. */
export {};

const ja = (() => {
  try {
    return (localStorage.getItem("knobwire.lang") ?? navigator.language).startsWith("ja");
  } catch {
    return navigator.language.startsWith("ja");
  }
})();

const el = document.createElement("footer");
el.className = "page-foot";
const say = (text: string) => {
  const s = document.createElement("span");
  s.textContent = text;
  el.append(s);
  return s;
};
const simulated = say(ja ? "Sensor (simulated) は模擬デバイスです。" : "Sensor (simulated) is not a real device.");
if (!window.knobwireData?.saved)
  say(ja ? "このタブの記録と設定は保存されません（ほかのタブで開いているか、保存が許可されていません）。" : "Records and settings in this tab are not saved (the page is open in another tab, or storage is blocked).");
const a = document.createElement("a");
a.href = "https://github.com/ie3jp/knobwire";
a.target = "_blank";
a.rel = "noopener";
a.textContent = "GitHub";
el.append(a);
document.body.append(el);
window.knobwireUsb?.subscribe((s) => (simulated.hidden = s.state === "connected"));
const st = document.createElement("style");
st.textContent = `body{min-height:100vh;display:flex;flex-direction:column}#app{flex:1}.page-foot{display:flex;flex-wrap:wrap;gap:4px 16px;width:100%;max-width:1264px;margin:0 auto;padding:16px 32px 24px;color:var(--faint);font-size:var(--fs-sm)}@media(max-width:600px){.page-foot{padding:16px 16px 24px}}`;
document.head.append(st);

/** A small, quiet note that this is a demo, with a link to the sample sketch and the source. */
const ja = (() => {
  try {
    return (localStorage.getItem("knobwire.lang") ?? navigator.language).startsWith("ja");
  } catch {
    return navigator.language.startsWith("ja");
  }
})();

const el = document.createElement("div");
el.className = "demo-note";
el.innerHTML = ja
  ? `デモ（模擬デバイス） · <a href="#/sample">実機用のコード</a> · <a href="https://github.com/ie3jp/knobwire" target="_blank" rel="noopener">GitHub</a>`
  : `Demo with a simulated device · <a href="#/sample">Code for a real device</a> · <a href="https://github.com/ie3jp/knobwire" target="_blank" rel="noopener">GitHub</a>`;
document.body.append(el);
const st = document.createElement("style");
st.textContent = `main{padding-bottom:88px!important}.demo-note{position:fixed;left:50%;bottom:12px;transform:translateX(-50%);max-width:calc(100% - 32px);padding:6px 12px;border-radius:8px;background:var(--panel2,#1c1c1f);border:1px solid var(--line,#2a2a2e);color:var(--muted,#9a9aa2);font-size:12px;line-height:1.5;z-index:50;text-align:center}.demo-note a{color:var(--text,#eee)}`;
document.head.append(st);
export {};

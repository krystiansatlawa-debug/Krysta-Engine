// Diagnose the entire startup, including failure to import the adapted preload.
const root = document.getElementById("root")!;
const startup = document.getElementById("krysta-startup")!;
const message = document.getElementById("krysta-startup-message")!;
let reportBoot: ((stage: string, detail?: unknown)=>Promise<unknown>) | undefined;
const fail = (error: unknown) => {
  startup.hidden = false;
  message.textContent = "Błąd uruchomienia: " + String(error instanceof Error ? error.message : error);
  document.documentElement.dataset.krystaBoot = "failed";
  console.error("Krysta startup", error);
  void reportBoot?.("failed",message.textContent).catch(()=>{});
};
const timeout = setTimeout(() => fail("Interfejs nie wystartował w ciągu 30 sekund. Uruchom ponownie aplikację."), 30000);
async function boot() {
  try {
    message.textContent = "Łączenie z silnikiem Rust…";
    const {ipcRenderer} = await import("./transport");
    reportBoot = (stage,detail=null)=>ipcRenderer.invoke("krysta:boot-report",stage,detail);
    ipcRenderer.on("krysta-auth-status",(_event,status)=>{
      if (!status || typeof status.message !== "string") return;
      let panel=document.getElementById("krysta-auth-feedback");
      if (!panel) {
        panel=document.createElement("aside"); panel.id="krysta-auth-feedback";
        panel.setAttribute("role","status");
        Object.assign(panel.style,{position:"fixed",right:"18px",top:"64px",maxWidth:"380px",padding:"12px",zIndex:"2147483647",background:"#20242b",color:"#fff",border:"1px solid #525866",borderRadius:"8px",font:"14px system-ui"});
        document.body.appendChild(panel);
      }
      panel.textContent=status.message;
      if (status.stage==="error" || status.stage==="success") {
        const close=document.createElement("button");close.textContent="×";close.setAttribute("aria-label","Zamknij");
        close.style.cssText="margin-left:12px;background:none;border:0;color:inherit;font-size:18px;cursor:pointer";
        close.onclick=()=>panel?.remove();panel.appendChild(close);
      }
    });
    await import("../../../preload/index");
    const result = await globalThis.electron.ping();
    if (result !== "pong") throw new Error("Nieprawidłowa odpowiedź silnika Rust");
    await reportBoot("bridge-ready");
    message.textContent = "Ładowanie oryginalnego interfejsu…";
    await import("../main");
    // ReactDOM render is asynchronous; wait for the real app title/sidebar.
    const deadline = Date.now() + 25000;
    while (!root.querySelector(".title-bar")) {
      if (Date.now() > deadline) throw new Error("React nie wyświetlił głównego okna");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const [version,library] = await Promise.all([globalThis.electron.getVersion(),globalThis.electron.getLibrary("all")]);
    if(version!=="1.0.77" || !Array.isArray(library))throw new Error("Nieprawidłowa odpowiedź biblioteki");
    await reportBoot("ready",{version,ping:result,libraryIsArray:true,titleBar:true});
    clearTimeout(timeout);
    startup.hidden = true;
    document.documentElement.dataset.krystaBoot = "ready";
    const notice = document.createElement("div");
    notice.textContent = "Krysta 1.0.77 · Tauri — migracja w toku";
    notice.setAttribute("role", "status");
    Object.assign(notice.style, {
      position: "fixed", bottom: "0", left: "50%", transform: "translateX(-50%)",
      background: "#422006", color: "#fef3c7", padding: "5px 12px",
      borderRadius: "6px 6px 0 0", font: "12px sans-serif", zIndex: "2147483647",
      pointerEvents: "none",
    });
    document.body.appendChild(notice);
    void (async () => {
      const profiles = await ipcRenderer.invoke("krysta:legacy-profiles");
      if (!Array.isArray(profiles) || !profiles.length) return;
      const panel = document.createElement("aside");
      Object.assign(panel.style,{position:"fixed",right:"18px",bottom:"36px",padding:"12px",background:"#20242b",color:"#fff",border:"1px solid #525866",borderRadius:"8px",zIndex:"2147483646",font:"14px system-ui",maxWidth:"340px"});
      const select = document.createElement("select");
      select.setAttribute("aria-label","Profil starej Krysty");
      for (const profile of profiles) {
        const option = document.createElement("option");option.value=profile.id;option.textContent=profile.name;select.appendChild(option);
      }
      const button=document.createElement("button");button.textContent="Importuj bibliotekę";
      const status=document.createElement("p");status.setAttribute("role","status");
      status.textContent="Zamknij starą Krystę przed importem. Oryginalna baza pozostanie bez zmian.";
      const close=document.createElement("button");close.textContent="×";close.setAttribute("aria-label","Ukryj import");close.onclick=()=>panel.remove();
      button.onclick=async()=>{
        if (!confirm("Zaimportować dane lokalne z wybranego profilu bez nadpisywania obecnej biblioteki?")) return;
        button.disabled=true;status.textContent="Importowanie…";
        try {
          const result=await ipcRenderer.invoke("krysta:import-legacy",select.value);
          status.textContent="Import zakończony. Możesz ponownie otworzyć bibliotekę.";
          notice.textContent="Krysta 1.0.77 · Tauri — zaimportowano dane lokalne";
          console.info("Legacy import completed",result);
        } catch(error) { status.textContent="Import nieudany: "+String(error); }
        finally {button.disabled=false;}
      };
      panel.append(select,button,close,status);document.body.appendChild(panel);
    })().catch(error=>console.warn("Legacy profile detection failed",String(error)));
  } catch (error) {
    clearTimeout(timeout);
    fail(error);
  }
}
void boot();

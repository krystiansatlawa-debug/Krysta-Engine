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
    const [version,library] = await Promise.all([globalThis.electron.getVersion(),globalThis.electron.getLibrary(true)]);
    if(version!=="1.0.77" || !Array.isArray(library))throw new Error("Nieprawidłowa odpowiedź biblioteki");
    await reportBoot("ready",{version,ping:result,libraryIsArray:true,titleBar:true});
    clearTimeout(timeout);
    startup.hidden = true;
    document.documentElement.dataset.krystaBoot = "ready";
    const notice = document.createElement("div");
    notice.textContent = "Krysta 1.0.77 · Tauri — profil testowy; dane starej wersji nie zostały zaimportowane";
    notice.setAttribute("role", "status");
    Object.assign(notice.style, {
      position: "fixed", bottom: "0", left: "50%", transform: "translateX(-50%)",
      background: "#422006", color: "#fef3c7", padding: "5px 12px",
      borderRadius: "6px 6px 0 0", font: "12px sans-serif", zIndex: "2147483647",
      pointerEvents: "none",
    });
    document.body.appendChild(notice);
  } catch (error) {
    clearTimeout(timeout);
    fail(error);
  }
}
void boot();

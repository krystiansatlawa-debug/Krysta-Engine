// Keep the original routes, React components and styles. The preload module is
// adapted only by tauri.vite.config.ts; the Electron build stays untouched.
import "../../../preload/index";

const notice = document.createElement("div");
notice.textContent = "Krysta 1.0.77 · Tauri — wersja migracyjna, nie używaj do ważnych danych";
notice.setAttribute("role", "status");
Object.assign(notice.style, {
  position: "fixed", bottom: "0", left: "50%", transform: "translateX(-50%)",
  background: "#422006", color: "#fef3c7", padding: "5px 12px",
  borderRadius: "6px 6px 0 0", font: "12px sans-serif", zIndex: "2147483647",
  pointerEvents: "none",
});
document.body.appendChild(notice);
void import("../main").catch(error => {
  console.error("Krysta migration bootstrap failed", error);
  const root = document.getElementById("root");
  if (root) root.textContent = "Nie udało się uruchomić interfejsu migracyjnego. " + String(error);
});

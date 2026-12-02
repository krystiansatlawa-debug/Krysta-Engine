import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SyncIcon, LinkExternalIcon, PersonIcon } from "@primer/octicons-react";
import { Button } from "@renderer/components";
import { useLibrary } from "@renderer/hooks";
import {
  SettingsIntegrationCard,
  SettingsIntegrationLastSynced,
} from "./settings-integration-card";

const supportedAwards = new Set([
  "gtav-legacy", "gtav-enhanced", "rdr2", "gtaiv", "maxpayne3", "lanoire",
]);

// IPC errors can include a wrapper and internal details; only display known safe reasons.
function awardErrorReason(error: unknown, pl: boolean) {
  const message = error instanceof Error ? error.message : String(error);
  const status = /\bHTTP (\d{3})\b/.exec(message)?.[1];
  if (status === "401") return pl ? "sesja wygasła (401)" : "session expired (401)";
  if (status === "403") return pl ? "Rockstar odmówił dostępu (403)" : "Rockstar denied access (403)";
  if (status === "429") return pl ? "limit zapytań (429), spróbuj później" : "rate limited (429), try later";
  if (status) return `HTTP ${status}`;
  if (/account changed/i.test(message)) return pl ? "zmieniło się konto lub sesja" : "account or session changed";
  if (/not JSON|invalid Rockstar achievements JSON|achievement data missing|invalid Rockstar achievements response/i.test(message))
    return pl ? "nieoczekiwany format odpowiedzi Rockstar" : "unexpected Rockstar response format";
  if (/fetch failed|network|timeout|timed out|abort/i.test(message))
    return pl ? "błąd sieci lub przekroczony czas" : "network error or timeout";
  return pl ? "nie udało się odczytać danych osiągnięć" : "could not read achievement data";
}

export function SettingsRockstar() {
  const { i18n } = useTranslation("settings");
  const pl = i18n.language.startsWith("pl");
  const { updateLibrary } = useLibrary();
  const [state, setState] = useState<Awaited<ReturnType<typeof window.electron.scanRockstar>> | null>(null);
  const [account, setAccount] = useState<Awaited<ReturnType<typeof window.electron.getRockstarAccount>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [awaitingLogin, setAwaitingLogin] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let active = true;
    void Promise.allSettled([
      window.electron.getRockstarAccount(),
      window.electron.scanRockstar(),
    ]).then(([profile, scan]) => {
      if (!active) return;
      if (profile.status === "fulfilled") setAccount(profile.value);
      if (scan.status === "fulfilled") setState(scan.value);
      if (profile.status === "rejected" || scan.status === "rejected")
        setNotice(pl ? "Nie udało się sprawdzić integracji Rockstar." : "Could not check Rockstar integration.");
      setLoading(false);
    });
    return () => { active = false; };
  }, [pl]);

  // Check only while a user-initiated sign-in is pending. Never poll in the background.
  useEffect(() => {
    if (!awaitingLogin) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 180000;
    const check = async () => {
      try {
        const profile = await window.electron.getRockstarAccount();
        if (!active) return;
        if (profile.connected && !profile.requiresReconnect && !profile.unverified) {
          setAccount(profile);
          setAwaitingLogin(false);
          setNotice(pl ? "Konto połączone. Możesz zsynchronizować gry i osiągnięcia." : "Account connected. You can sync games and achievements.");
          return;
        }
      } catch {
        // A temporary network error does not mean the user signed out.
      }
      if (!active) return;
      if (Date.now() >= deadline) {
        setAwaitingLogin(false);
        setNotice(pl ? "Nie potwierdzono logowania. Spróbuj ponownie." : "Sign-in was not confirmed. Try again.");
      } else {
        timer = setTimeout(() => void check(), 3000);
      }
    };
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [awaitingLogin, pl]);

  const run = async (action: "connect" | "disconnect" | "sync" | "open" | "chooseLauncher" | "chooseGame") => {
    if (busy) return;
    setBusy(true);
    setNotice("");
    try {
      if (action === "connect") {
        await window.electron.connectRockstarAccount();
        setAwaitingLogin(true);
        return;
      }
      if (action === "disconnect") {
        setAwaitingLogin(false);
        await window.electron.disconnectRockstarAccount();
        setAccount(await window.electron.getRockstarAccount());
        return;
      }
      if (action === "open") {
        await window.electron.openRockstarLauncher();
        return;
      }
      if (action === "chooseLauncher" || action === "chooseGame") {
        const chosen = await (action === "chooseLauncher"
          ? window.electron.selectRockstarLauncherFolder()
          : window.electron.selectRockstarGameFolder());
        if (chosen) setState(chosen);
        return;
      }
      const scan = await window.electron.scanRockstar();
      setState(scan);
      const profile = await window.electron.getRockstarAccount();
      setAccount(profile);
      if (scan.installed || scan.games.length > 0) {
        const result = await window.electron.importRockstar();
        setState({ ...scan, lastSync: result.lastSync });
        await updateLibrary();
      }
      if (!profile.connected || profile.requiresReconnect || profile.unverified) {
        setNotice(profile.unverified ? (pl ? "Nie udało się potwierdzić sesji. Spróbuj ponownie." : "Session verification failed. Try again.") : (pl ? "Aby pobrać osiągnięcia, połącz ponownie konto Rockstar." : "Reconnect your Rockstar account to fetch achievements."));
        return;
      }
      const titles = [...new Set(scan.games.map((game) => game.id))].filter((id) => supportedAwards.has(id));
      let succeeded = 0, unlocks = 0;
      const failures: string[] = [];
      // Only two concurrent requests; reuse the verified profile in the main process.
      for (let offset = 0; offset < titles.length; offset += 2) {
        const batch = titles.slice(offset, offset + 2);
        const results = await Promise.allSettled(batch.map(id => window.electron.getRockstarAccountAwards(id)));
        results.forEach((result, index) => {
          if (result.status === "fulfilled") {
            unlocks += result.value.awards.length;
            succeeded++;
          } else {
            failures.push(`${batch[index]}: ${awardErrorReason(result.reason, pl)}`);
          }
        });
      }
      setNotice(pl
        ? `Gry wykryte: ${scan.games.length}. Odczyt osiągnięć: ${succeeded}/${titles.length} obsługiwanych gier, ${unlocks} odblokowań.${failures.length ? ` Niepełna synchronizacja. ${failures.join("; ")}. Poprzednie osiągnięcia nie są usuwane przy błędzie odczytu.` : ""}`
        : `Games detected: ${scan.games.length}. Achievement reads: ${succeeded}/${titles.length} supported games, ${unlocks} unlocks.${failures.length ? ` Partial sync. ${failures.join("; ")}. Previous achievements are not removed on read failure.` : ""}`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  };

  return (
    <SettingsIntegrationCard
      title="Rockstar Games"
      logo={<span style={{ fontWeight: "bold", color: "#ffab00" }}>R★</span>}
      loading={loading}
      status={awaitingLogin ? (pl ? "Logowanie" : "Signing in") : account?.requiresReconnect ? (pl ? "Wymagane ponowne połączenie" : "Reconnect required") : account?.unverified ? (pl ? "Sesja chwilowo niezweryfikowana" : "Session temporarily unverified") : account?.connected ? (pl ? "Połączono" : "Connected") : (pl ? "Niepołączono" : "Not connected")}
      statusTone={account?.requiresReconnect || account?.unverified ? "warning" : account?.connected ? "success" : "neutral"}
      actions={account?.connected ? (
        <>
          {account.requiresReconnect && <Button disabled={busy || awaitingLogin} onClick={() => void run("connect")}><LinkExternalIcon size={14} /> {pl ? "Połącz ponownie" : "Reconnect"}</Button>}
          <Button theme="outline" disabled={busy} onClick={() => void run("sync")}>
            <SyncIcon size={14} /> {pl ? "Synchronizuj" : "Sync"}
          </Button>
          <Button theme="danger" disabled={busy} onClick={() => void run("disconnect")}>
            {pl ? "Rozłącz" : "Disconnect"}
          </Button>
        </>
      ) : (
        <>
          {account?.unverified && <Button theme="outline" disabled={busy || awaitingLogin} onClick={() => void run("sync")}><SyncIcon size={14} /> {pl ? "Spróbuj ponownie" : "Retry"}</Button>}
          <Button disabled={busy || awaitingLogin || state?.supported === false} onClick={() => void run("connect")}>
            <LinkExternalIcon size={14} /> {account?.requiresReconnect ? (pl ? "Połącz ponownie" : "Reconnect") : (pl ? "Połącz konto" : "Connect account")}
          </Button>
        </>
      )}
    >
      {account?.connected ? (
        <div className="settings-integration-card__profile">
          <div className="settings-integration-card__avatar"><PersonIcon size={28} /></div>
          <div className="settings-integration-card__account">
            <span className="settings-integration-card__username">{account.username || "Rockstar Games"}</span>
            <SettingsIntegrationLastSynced lastSyncedAt={state?.lastSync ?? null} />
          </div>
        </div>
      ) : (
        <p className="settings-integration-card__description">
          {pl ? "Połącz konto Rockstar, aby odczytywać osiągnięcia i importować zainstalowane gry." : "Connect your Rockstar account to read achievements and import installed games."}
        </p>
      )}
      {awaitingLogin && <p role="status">{pl ? "Zaloguj się w oficjalnym oknie Rockstar." : "Sign in in the official Rockstar window."}</p>}
      {busy && <p role="status">{pl ? "Trwa operacja…" : "Working…"}</p>}
      {notice && <p role="status">{notice}</p>}
      <details>
        <summary>{pl ? "Opcje zaawansowane" : "Advanced options"}</summary>
        <p>{pl ? "Wykryte gry" : "Detected games"}: {state?.games.length ?? 0}</p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {!account?.connected && <Button theme="outline" disabled={busy || awaitingLogin || state?.supported === false} onClick={() => void run("sync")}>{pl ? "Importuj lokalne gry" : "Import local games"}</Button>}
          <Button theme="outline" disabled={busy || state?.supported === false} onClick={() => void run("chooseLauncher")}>{pl ? "Wskaż launcher" : "Locate launcher"}</Button>
          <Button theme="outline" disabled={busy || state?.supported === false} onClick={() => void run("chooseGame")}>{pl ? "Dodaj folder gry" : "Add game folder"}</Button>
          <Button theme="outline" disabled={busy || !state?.installed} onClick={() => void run("open")}>{pl ? "Otwórz launcher" : "Open launcher"}</Button>
        </div>
        <small>{pl ? "Odczyt osiągnięć z konta Rockstar nie zmienia osiągnięć Steam ani Epic. Interfejs Rockstar może wymagać ponownego logowania." : "Rockstar achievement reads do not modify Steam or Epic achievements. The Rockstar interface may require reauthentication."}</small>
      </details>
    </SettingsIntegrationCard>
  );
}

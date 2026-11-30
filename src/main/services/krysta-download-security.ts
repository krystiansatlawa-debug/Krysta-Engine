// The launcher no longer requests antivirus or reputation scans.
// Compatibility API retained for callers of older launcher interfaces.
// This does not change Windows security settings or certify downloaded files.
import { app } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import type { Download } from "@types";
import { logger } from "./logger";

export function getSecurityScanStatus(_download: Download) {
  return { phase: "unverified", label: "Bezpieczeństwo niepotwierdzone", verified: false, inProgress: false, disclaimer: "Launcher nie przeprowadza skanowania antywirusowego." };
}
export function getSecurityScanPhase(_download: Download): string {
  return "unverified";
}
export function getSecurityCapabilities() {
  return { enabled: false, localScannerSupported: false, reputationConfigured: false, fileUploadEnabled: false, verifiedVerdictSupported: false };
}
export function getSecurityScanQueueStatus() {
  return { running: 0, queued: 0, total: 0 };
}
export async function readSecurityDecisionHistory(limit = 100) {
  const count = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 100;
  const directory = path.join(app.getPath("userData"), "security-shield");
  const entries: unknown[] = [];
  for (const name of ["decisions.jsonl.previous", "decisions.jsonl"]) {
    try {
      const filename = path.join(directory, name);
      if ((await fs.stat(filename)).size > 6 * 1024 * 1024) continue;
      for (const line of (await fs.readFile(filename, "utf8")).split("\n")) {
        try { const item = JSON.parse(line); if (item?.schema === 1 && item.verified === false && typeof item.timestamp === "string" && Number.isFinite(Date.parse(item.timestamp)) && (item.fingerprint === null || (typeof item.fingerprint === "string" && /^[a-f0-9]{64}$/.test(item.fingerprint))) && ["high", "review", "unverified"].includes(item.level) && Array.isArray(item.reasons) && item.reasons.every((reason: unknown) => typeof reason === "string")) entries.push({ schema: 1, timestamp: item.timestamp, fingerprint: item.fingerprint, level: item.level, reasons: item.reasons.slice(0, 100).map((reason: string) => reason.slice(0, 1000)), verified: false }); } catch { /* skip malformed entries */ }
        if (entries.length > count * 2) entries.splice(0, entries.length - count);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") logger.warn("[Security Shield] Nie udało się odczytać części historii."); }
  }
  return entries.slice(-count).reverse();
}

type ReputationReport =
  | { status: "unavailable" | "deferred" | "unknown"; stats?: never; analysisDate?: never; reputation?: never }
  | { status: "reported"; stats: Record<string, number>; analysisDate?: number; reputation?: number };

export async function lookupFileReputation(_sha256: string): Promise<ReputationReport> {
  return { status: "unavailable" };
}
export async function detectRegisteredAntivirus(): Promise<{ name: string; productState: number | null }[] | null> {
  return null;
}
export async function recheckAmbiguousReputation(_sha256: string, initial: ReputationReport): Promise<{ initial: ReputationReport; repeated: ReputationReport | null }> {
  return { initial, repeated: null };
}
export function assessReputation(report: Awaited<ReturnType<typeof lookupFileReputation>>) {
  if (report.status !== "reported" || !report.stats) return { level: "unknown", reason: "Brak wiarygodnego raportu reputacji.", requiresReview: true };
  const { malicious, suspicious, harmless, undetected } = report.stats;
  if (![malicious, suspicious, harmless, undetected].every(value => Number.isSafeInteger(value) && value >= 0)) return { level: "unknown", reason: "Nieprawidłowe liczniki raportu reputacji.", requiresReview: true };
  if (malicious >= 2) return { level: "high", reason: "Co najmniej dwa silniki zgłaszają zagrożenie; wymagana weryfikacja.", requiresReview: true };
  if (malicious > 0 || suspicious > 0) return { level: "ambiguous", reason: "Niejednoznaczne wykrycie. Możliwy fałszywy alarm, ale nie potwierdzono bezpieczeństwa.", requiresReview: true };
  const date = report.analysisDate;
  if (typeof date !== "number" || !Number.isSafeInteger(date) || date <= 0 || date * 1000 > Date.now() || Date.now() - date * 1000 > 7 * 86400000 || harmless + undetected < 10) return { level: "unknown", reason: "Raport nieaktualny lub niewystarczający.", requiresReview: true };
  return { level: "no-detections", reason: "Brak wykryć w dostępnym raporcie; nie stanowi gwarancji bezpieczeństwa.", requiresReview: false };
}


export async function scanCompletedDownload(_download: Download, _afterExtraction = false): Promise<boolean> {
  return false;
}

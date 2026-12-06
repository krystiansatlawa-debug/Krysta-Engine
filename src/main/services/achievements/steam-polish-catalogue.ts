import { net } from "electron";
import type { SteamAchievement } from "@types";
import { hasTrackedGamesRunning, onTrackedGamesRunningChange } from "../game-running-state";
import { parseSteamPolishText, overlaySteamPolishText, type SteamText } from "./steam-polish-text";

const cache = new Map<string,{expires:number;text:Map<string,SteamText>}>();
const pending = new Map<string,Promise<Map<string,SteamText>>>();
const ttl = 30 * 60_000;
async function load(appId: string): Promise<Map<string,SteamText>> {
  if (hasTrackedGamesRunning()) return new Map();
  const saved = cache.get(appId);
  if (saved && saved.expires > Date.now()) return saved.text;
  const existing = pending.get(appId);
  if (existing) return existing;
  if (pending.size >= 2) return new Map();
  const controller = new AbortController();
  const unsubscribe = onTrackedGamesRunningChange(() => {
    if (hasTrackedGamesRunning()) controller.abort();
  });
  const task = (async () => {
    try {
      if (hasTrackedGamesRunning()) return new Map<string,SteamText>();
      const url = "https://steamcommunity.com/stats/"+appId+"/achievements?l=polish";
      const response = await net.fetch(url,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(6000)]),redirect:"error",headers:{"Accept-Language":"pl-PL,pl;q=0.9"}});
      if (!response.ok || Number(response.headers.get("content-length")) > 4_000_000) return new Map<string,SteamText>();
      const text = parseSteamPolishText(await response.text(),appId);
      controller.signal.throwIfAborted();
      cache.delete(appId);
      cache.set(appId,{expires:Date.now()+(text.size?ttl:60_000),text});
      while (cache.size>16) { const first=cache.keys().next().value; if (first===undefined) break; cache.delete(first); }
      return text;
    } catch { return new Map<string,SteamText>(); }
    finally { unsubscribe(); pending.delete(appId); }
  })();
  pending.set(appId,task);
  return task;
}
export async function officialPolishSteamCatalogue(appId:string, catalogue:SteamAchievement[], language:string):Promise<SteamAchievement[]> {
  if (!/^pl(?:[-_]|$)/i.test(language) || !/^\d{1,10}$/.test(appId) || !catalogue.length || hasTrackedGamesRunning()) return catalogue;
  const text = await load(appId);
  return text.size && !hasTrackedGamesRunning() ? overlaySteamPolishText(catalogue,text) : catalogue;
}

// Identity profile for the 2026 remake. Never reuse the 2013 game's IDs.
export const blackFlagResyncedProfile = {
  steamAppId: "3751950",
  ubisoftProductIds: ["65043", "66088"],
  source: "ubisoft-connect-spool",
} as const;

export const isBlackFlagResyncedProduct = (id: string) =>
  blackFlagResyncedProfile.ubisoftProductIds.some(value => value === id);

export function resolveResyncedProduct(title: string, ownedId: string, installedId?: string) {
  if (title.toLowerCase().replace(/[^a-z0-9]/g, "") !== "assassinscreedblackflagresynced") return null;
  if (isBlackFlagResyncedProduct(ownedId)) return ownedId;
  return installedId && isBlackFlagResyncedProduct(installedId) ? installedId : null;
}

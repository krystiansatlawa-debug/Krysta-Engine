/** Source declarations are not independent verification. Never infer support from
 * a publisher name, a game catalogue entry, or a filename extension. */
export type AchievementHint = "likely" | "reported-unavailable" | "unknown";

export function getRepackAchievementHint(option: {
  title: string;
  description?: unknown;
  achievementSupport?: unknown;
}): AchievementHint {
  const declaration = option.achievementSupport;
  const text = [option.title, typeof option.description === "string" ? option.description.slice(0, 12000) : ""]
    .join("\n").normalize("NFKC").toLowerCase();
  const negative = declaration === false ||
    /(?<![\p{L}\p{N}])(?:no achievements|without achievements|achievements?\s*[:=-]?\s*(?:not supported|not enabled|not included|unsupported|disabled|unavailable|not working)|(?:brak|bez) osiągnięć|osiągnięcia\s*[:=-]?\s*(?:niedostępne|wyłączone|nie działają|nieobsługiwane))(?![\p{L}\p{N}])/u.test(text);
  const positive = declaration === true ||
    /(?<![\p{L}\p{N}])(?:achievements?\s*[:=-]?\s*(?:supported|enabled|working|included)|(?<!not )supports achievements|(?<!not )with achievements|osiągnięcia\s*[:=-]?\s*(?:obsługiwane|włączone|działają)|obsługa osiągnięć)(?![\p{L}\p{N}])/u.test(text);
  if (negative && positive) return "unknown";
  if (negative) return "reported-unavailable";
  if (positive) return "likely";
  return "unknown";
}

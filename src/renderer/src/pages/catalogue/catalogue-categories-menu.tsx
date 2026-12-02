import { ChevronDownIcon, ChevronUpIcon, ChevronRightIcon } from "@primer/octicons-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router-dom";
import { getSteamTagLabel } from "@shared";
import { getLocalizedSteamMetadata } from "@renderer/hooks/use-catalogue";

const featuredCategories = [
  { id: 599, name: "Simulation", artAppId: 227300 },
  { id: 1659, name: "Zombies", artAppId: 108600 },
  { id: 1774, name: "Shooter", artAppId: 730 },
  { id: 1663, name: "FPS", artAppId: 782330 },
  { id: 4168, name: "Military", artAppId: 107410 },
  { id: 1662, name: "Survival", artAppId: 305620 },
];

const quickTags = [
  [1695, "Open World"],
  [1667, "Horror"],
  [4175, "Realistic"],
  [3810, "Sandbox"],
  [12472, "Management"],
  [3839, "First-Person"],
  [1685, "Co-op"],
  [1742, "Story Rich"],
  [122, "RPG"],
  [4166, "Atmospheric"],
] as const;

// The menu follows Steam's seven genre/theme columns. Each combined
// category uses one representative Steam tag in the current live search API.
type GenreEntry = readonly [english: string, polish: string, fallbackId?: number];
const genreColumns: readonly (readonly GenreEntry[])[] = [
  [
    ["FPS", "Strzelanka z perspektywą pierwszej osoby", 1663],
    ["Third-Person Shooter", "Strzelanka z perspektywą trzeciej osoby", 3814],
    ["Hack and Slash", "Hack and slash", 1646],
    ["Rhythm", "Zręcznościowe i rytmiczne"],
    ["Platformer", "Platformowe i runnery", 1625],
    ["Shoot 'Em Up", "Shoot 'em up"],
    ["Fighting", "Bijatyki i sztuki walki", 1743],
  ],
  [
    ["Hidden Object", "Ukryty obiekt", 1738],
    ["Casual", "Rekreacyjne", 597],
    ["Metroidvania", "Metroidvania", 1628],
    ["Puzzle", "Łamigłówki", 1664],
    ["Adventure", "Przygodowe RPG", 21],
    ["Visual Novel", "Powieści wizualne", 3799],
    ["Story Rich", "Bogata fabuła", 1742],
  ],
  [
    ["Action RPG", "RPG akcji", 4231],
    ["Tactical RPG", "Strategiczne i taktyczne RPG", 21725],
    ["JRPG", "JRPG", 4434],
    ["Roguelike", "Rogue-like i rogue-lite", 1716],
    ["Turn-Based Combat", "Turowe RPG", 4325],
    ["CRPG", "Przygodowe RPG", 4474],
    ["Party-Based RPG", "Drużynowe"],
  ],
  [
    ["Automation", "Symulatory budowania i automatyzacji", 255534],
    ["Job Simulator", "Symulatory hobby i pracy"],
    ["Dating Sim", "Symulatory randkowania", 9551],
    ["Farming Sim", "Symulatory rolnictwa i wytwarzania", 87918],
    ["Space Sim", "Symulatory kosmosu i lotów"],
    ["Life Sim", "Wciągające symulatory i symulatory życia", 10235],
    ["Sandbox", "Piaskownice i symulatory fizyki", 3810],
  ],
  [
    ["Turn-Based Strategy", "Strategiczne turowe", 1741],
    ["RTS", "Strategiczne czasu rzeczywistego", 1676],
    ["Tower Defense", "Tower defense", 1645],
    ["Card Game", "Karciane i planszowe", 1666],
    ["City Builder", "Gry o budowaniu miast i osad", 4328],
    ["Grand Strategy", "Strategiczne globalne i 4X"],
    ["Wargame", "Strategiczne wojskowe"],
  ],
  [
    ["Management", "Symulatory sportowe i menedżery sportowe", 12472],
    ["Racing", "Wyścigowe", 699],
    ["Automobile Sim", "Symulator wyścigowy"],
    ["Team-Based", "Sporty zespołowe"],
    ["Golf", "Sporty indywidualne"],
    ["Sports", "Sportowe", 701],
  ],
  [
    ["Horror", "Horrory", 1667],
    ["Sci-fi", "Science fiction i cyberpunk", 3942],
    ["Space", "Kosmos", 1755],
    ["Open World", "Otwarty świat", 1695],
    ["Anime", "Anime"],
    ["Survival", "Survival", 1662],
    ["Detective", "Tajemnicze i detektywistyczne", 5613],
  ],
];
let cachedGenreTags: Record<string,number> | undefined;
const normalizeTagName = (name:string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

export function CatalogueCategoriesMenu({
  onChooseTag,
}: Readonly<{ onChooseTag: (id: number) => void }>) {
  const { t, i18n } = useTranslation("home");
  const { key } = useLocation();
  const details = useRef<HTMLDetailsElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [opened, setOpened] = useState(false);
  const [tagMetadata, setTagMetadata] = useState(cachedGenreTags);
  const [metadataError, setMetadataError] = useState(false);
  const [metadataAttempt, setMetadataAttempt] = useState(0);
  const pl = i18n.language.startsWith("pl");
  useEffect(() => {
    if (!opened || tagMetadata) return;
    let active = true;
    setMetadataError(false);
    void getLocalizedSteamMetadata<Record<string, number>>("/catalogue/steam/tags", "en")
      .then(data => {
        const entries = Object.entries(data.en ?? {}).filter(([,id]) => Number.isSafeInteger(id) && id > 0);
        if (!entries.length) throw Error("Missing Steam tags");
        cachedGenreTags = Object.fromEntries(entries.map(([name,id])=>[normalizeTagName(name),id]));
        if (active) setTagMetadata(cachedGenreTags);
      }).catch(() => { if (active) setMetadataError(true); });
    return () => {active=false;};
  }, [opened, tagMetadata, metadataAttempt]);
  const label = (id: number, name: string) =>
    getSteamTagLabel(id, i18n.language, name);

  useEffect(() => {
    const menu = details.current;
    if (!menu) return;

    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.contains(event.target)) {
        menu.open = false;
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !menu.open) return;
      menu.open = false;
      menu.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, []);

  useEffect(() => {
    if (details.current) details.current.open = false;
  }, [key]);

  const choose = (id: number) => {
    if (details.current) details.current.open = false;
    onChooseTag(id);
  };

  return (
    <details className="catalogue-layout__categories" ref={details} onToggle={event=>setOpened(event.currentTarget.open)}>
      <summary>
        {t("store_categories")} <ChevronDownIcon size={12} />
      </summary>
      <div className="catalogue-category-menu">
        <div className="catalogue-category-menu__body">
          <h2>{t("store_popular_categories")}</h2>
          <div className="catalogue-category-menu__tiles">
            {featuredCategories.map(({ id, name, artAppId }) => (
              <button type="button" key={id} onClick={() => choose(id)}>
                <img
                  src={`https://shared.steamstatic.com/store_item_assets/steam/apps/${artAppId}/header.jpg`}
                  alt=""
                />
                <span>{label(id, name)}</span>
              </button>
            ))}
          </div>
          <div className="catalogue-category-menu__quick-tags">
            {quickTags.map(([id, name]) => (
              <button type="button" key={id} onClick={() => choose(id)}>
                {label(id, name)}
              </button>
            ))}
            <Link to="/catalogue/tags">
              {t("store_show_all_tags")} <ChevronRightIcon size={12} />
            </Link>
          </div>
          <div className="catalogue-category-menu__heading">
            <h2>{expanded ? (pl ? "Wszystkie gatunki i motywy" : "All genres and themes") : t("store_genres_and_themes")}</h2>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {t(
                expanded
                  ? "store_collapse_categories"
                  : "store_expand_categories"
              )}{" "}
              {expanded ? <ChevronUpIcon size={14} /> : <ChevronDownIcon size={14} />}
            </button>
          </div>
          <div className="catalogue-category-menu__columns">
            {genreColumns.map((column) => (
              <div key={column[0][0]}>
                {(expanded ? column : column.slice(0, 3)).map(([name, polish, fallbackId]) => {
                  const id = tagMetadata?.[normalizeTagName(name)] ?? fallbackId;
                  return <button type="button" key={name}
                    disabled={!id}
                    title={!id ? (pl ? "Oczekiwanie na dane tagu Steam" : "Waiting for Steam tag data") : undefined}
                    onClick={() => { if(id) choose(id); }}>
                    {pl ? polish : name}
                  </button>;
                })}
              </div>
            ))}
          </div>
          {!tagMetadata && <div className="catalogue-category-menu__metadata" role="status">
            {metadataError ? <><span>{pl ? "Nie udało się pobrać części tagów." : "Some tags could not be loaded."}</span>
              <button type="button" onClick={()=>setMetadataAttempt(n=>n+1)}>{pl ? "Ponów" : "Retry"}</button></>
              : <span>{pl ? "Wczytywanie tagów Steam…" : "Loading Steam tags…"}</span>}
          </div>}

        </div>
      </div>
    </details>
  );
}

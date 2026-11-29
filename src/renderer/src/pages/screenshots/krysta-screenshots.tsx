import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, Image as ImageIcon, RefreshCw, Film, Play, Settings2, Square } from "lucide-react";
import { Link } from "react-router-dom";
import { Modal } from "@renderer/components";
import { RecordingTrimPanel } from "../recordings/recording-trim-panel";
import type { LocalScreenshot } from "@types";
import { toLocalScreenshotUrl } from "@shared";
import { GalleryLightbox } from "../game-details/gallery-slider/gallery-lightbox";
import type { GalleryMediaItem } from "../game-details/gallery-slider/gallery-slider";
import "./krysta-screenshots.scss";

type Souvenir = Awaited<
  ReturnType<typeof window.electron.getKrystaSouvenirGallery>
>[number];
type RecordingState=Awaited<ReturnType<typeof window.electron.krystaRecordingsState>>;
type Recording=RecordingState["clips"][number];
type GalleryEntry = {
  id: string;
  gameTitle: string;
  path: string;
  previewPath: string;
  capturedAt: number;
  kind: "manual" | "achievement" | "recording";
  recording?:Recording;
  achievementNames: string[];
};
const PAGE_SIZE = 80;
export default function KrystaScreenshots() {
  const { i18n } = useTranslation();
  const pl = i18n.language.startsWith("pl");
  const [items, setItems] = useState<LocalScreenshot[]>([]);
  const [souvenirs, setSouvenirs] = useState<Souvenir[]>([]);
  const [recordings,setRecordings]=useState<RecordingState|null>(null);
  const [clip,setClip]=useState<Recording|null>(null);
  const [clipUrl,setClipUrl]=useState("");
  const [clipBusy,setClipBusy]=useState(false);
  const [confirmDelete,setConfirmDelete]=useState(false);
  const editRequest=useRef(0);
  const videoUrl=useRef("");
  const closeClip=()=>{editRequest.current++;if(videoUrl.current)URL.revokeObjectURL(videoUrl.current);videoUrl.current="";setClipUrl("");setClipBusy(false);setClip(null);setConfirmDelete(false);};
  useEffect(()=>()=>{editRequest.current++;if(videoUrl.current)URL.revokeObjectURL(videoUrl.current);},[]);
  const [kindFilter, setKindFilter] = useState<
    "all" | "manual" | "achievement" | "recording"
  >("all");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [importMessage, setImportMessage] = useState("");
  const [importing, setImporting] = useState(false);
  const [search, setSearch] = useState("");
  const [gameFilter, setGameFilter] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const revision = useRef(0);
  const mounted = useRef(true);
  const reload = useCallback(async () => {
    const started = revision.current;
    try {
      const [latest, achievements, videos] = await Promise.all([
        window.electron.getLocalScreenshots(),
        window.electron.getKrystaSouvenirGallery(),
        window.electron.krystaRecordingsState().catch(()=>null),
      ]);
      if (!mounted.current || started !== revision.current) return;
      setItems(latest);
      setSouvenirs(achievements);
      setRecordings(videos);
      setError("");
    } catch (e) {
      if (mounted.current && started === revision.current) setError(String(e));
    } finally {
      if (mounted.current && started === revision.current) setLoaded(true);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    // Subscribe first, so an older pending read cannot overwrite live changes.
    const stop = window.electron.onLocalScreenshotsChange((next) => {
      revision.current++;
      setItems(next);
      // Drop previously indexed souvenirs immediately on account changes, then
      // recheck ownership via the main process before displaying them again.
      setSouvenirs([]);
      setLoaded(true);
      setError("");
      void reload();
    });
    void reload();
    const refresh = () => {
      if (!document.hidden) void reload();
    };
    const timer = setInterval(refresh, 30000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      mounted.current = false;
      revision.current++;
      stop();
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [reload]);
  const entries = useMemo<GalleryEntry[]>(() => {
    const byPath = new Map<string, GalleryEntry>();
    for (const local of items) {
      const identity = local.path.toLocaleLowerCase();
      if (byPath.has(identity)) continue;
      byPath.set(identity, {
        id: "manual:" + local.clientId,
        gameTitle: local.gameTitle,
        path: local.path,
        previewPath: local.previewPath ?? local.path,
        capturedAt: local.capturedAt,
        kind: "manual",
        achievementNames: [],
      });
    }
    for (const item of souvenirs) {
      const identity = item.path.toLocaleLowerCase();
      const existing = byPath.get(identity);
      if (existing) {
        // Keep a single tile when a capture is registered as both a private
        // image and an achievement souvenir.
        existing.kind = "achievement";
        existing.achievementNames = item.achievementNames;
        continue;
      }
      byPath.set(identity, {
        id: "achievement:" + item.id,
        gameTitle: item.gameTitle,
        path: item.path,
        previewPath: item.path,
        capturedAt: item.capturedAt,
        kind: "achievement",
        achievementNames: item.achievementNames,
      });
    }
    const videos:GalleryEntry[]=(recordings?.clips??[]).map(c=>({id:"recording:"+c.id,gameTitle:c.game,path:"",previewPath:c.thumbnail??"",capturedAt:Date.parse(c.createdAt)||0,kind:"recording",achievementNames:c.achievement?[c.achievement]:[],recording:c}));
    return [...byPath.values(),...videos].sort((a,b)=>b.capturedAt-a.capturedAt||a.id.localeCompare(b.id));
  }, [items, souvenirs,recordings]);
  const games = useMemo(
    () =>
      [...new Set(entries.map((e) => e.gameTitle).filter(Boolean))].sort(
        (a, b) => a.localeCompare(b, i18n.language)
      ),
    [entries, i18n.language]
  );
  const filtered = useMemo(
    () =>
      entries.filter(
        (s) =>
          (kindFilter === "all" || s.kind === kindFilter) &&
          (!gameFilter || s.gameTitle === gameFilter) &&
          (!search ||
            (s.gameTitle + " " + s.achievementNames.join(" "))
              .toLocaleLowerCase()
              .includes(search.toLocaleLowerCase()))
      ),
    [entries, kindFilter, gameFilter, search]
  );
  const shown = filtered.slice(0, limit);
  const media = useMemo<GalleryMediaItem[]>(
    () =>
      filtered.filter(s=>s.kind!=="recording").map((s) => ({
        id: s.id,
        type: "image" as const,
        src: toLocalScreenshotUrl(s.path),
        thumbnail: toLocalScreenshotUrl(s.previewPath),
        alt:
          s.gameTitle +
          " – " +
          new Date(s.capturedAt).toLocaleString(i18n.language),
      })),
    [filtered, i18n.language]
  );
  const activeIndex = selectedId
    ? media.findIndex((m) => m.id === selectedId)
    : -1;
  const folder = async () => {
    try {
      await window.electron.openScreenshotsFolder();
    } catch (e) {
      setError(String(e));
    }
  };
  const importPrivateFolder = async () => {
    setImporting(true);
    setImportMessage("");
    setError("");
    try {
      const result = await window.electron.selectPrivateScreenshotsFolder();
      if (!result) return;
      await reload();
      setImportMessage(
        pl
          ? `Zaimportowano ${result.imported} nowych zdjęć. Folder jest zapamiętany.`
          : `Imported ${result.imported} new photos. The folder is remembered.`
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setImporting(false);
    }
  };
  const clipAction=async(fn:()=>Promise<void>)=>{setClipBusy(true);try{await fn();await reload();}catch(e){setError(String(e));}finally{setClipBusy(false);}};
  const editClip=async(c:Recording)=>{
    const token=++editRequest.current;setClipBusy(true);
    try{const raw=await window.electron.krystaRecordingRead(c.id);if(token!==editRequest.current)return;
      if(videoUrl.current)URL.revokeObjectURL(videoUrl.current);
      videoUrl.current=URL.createObjectURL(new Blob([new Uint8Array(raw)],{type:"video/"+c.format}));setClipUrl(videoUrl.current);
    }catch(e){if(token===editRequest.current)setError(String(e));}
    finally{if(token===editRequest.current)setClipBusy(false);}
  };
  return (
    <main className="krysta-screenshots">
      <header className="krysta-screenshots__header">
        <ImageIcon size={26} />
        <div>
          <h1>{pl ? "Multimedia" : "Media"}</h1>
          <small>
            {pl
              ? "Zdjęcia i nagrania · od najnowszych"
              : "Screenshots and recordings · newest first"}{" "}
            · {entries.length}
          </small>
        </div>
        <div className="krysta-screenshots__buttons">
          <Link to="/settings?tab=screenshots&media=screenshots"><Settings2 size={16}/>{pl?"Ustawienia":"Settings"}</Link>
          <button type="button" onClick={()=>void clipAction(window.electron.krystaRecordingsFolder)}><FolderOpen size={16}/>{pl?"Folder nagrań":"Recordings folder"}</button>
          {recordings?.recording&&<button type="button" onClick={()=>void clipAction(window.electron.krystaRecordingStop)}><Square size={16}/>{pl?"Zatrzymaj nagrywanie":"Stop recording"}</button>}
          <button type="button" onClick={() => void reload()}>
            <RefreshCw size={16} />
            {pl ? "Odśwież" : "Refresh"}
          </button>
          <button type="button" onClick={() => void folder()}>
            <FolderOpen size={16} />
            {pl ? "Folder zdjęć" : "Screenshot folder"}
          </button>
          <button type="button" disabled={importing} onClick={() => void importPrivateFolder()}>
            <FolderOpen size={16} />
            {pl ? "Dodaj prywatny folder" : "Add private folder"}
          </button>
        </div>
      </header>
      <div className="krysta-screenshots__filters">
        <input
          aria-label={pl ? "Szukaj gry" : "Search game"}
          placeholder={pl ? "Szukaj gry…" : "Search game…"}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setLimit(PAGE_SIZE);
          }}
        />
        <select
          aria-label={pl ? "Rodzaj multimediów" : "Media type"}
          value={kindFilter}
          onChange={(e) => {
            setKindFilter(e.target.value as "all" | "manual" | "achievement" | "recording");
            setLimit(PAGE_SIZE);
          }}
        >
          <option value="all">{pl ? "Wszystkie multimedia" : "All media"}</option>
          <option value="recording">{pl?"Nagrania":"Recordings"}</option>
          <option value="manual">{pl ? "Z gry" : "Game captures"}</option>
          <option value="achievement">
            {pl ? "Z osiągnięć" : "Achievement captures"}
          </option>
        </select>
        <select
          aria-label={pl ? "Filtruj według gry" : "Filter by game"}
          value={gameFilter}
          onChange={(e) => {
            setGameFilter(e.target.value);
            setLimit(PAGE_SIZE);
          }}
        >
          <option value="">{pl ? "Wszystkie gry" : "All games"}</option>
          {games.map((g) => (
            <option key={g} value={g}>
              {g}
            </option>
          ))}
        </select>
      </div>
      {importMessage && <p role="status">{importMessage}</p>}
      {error && <p role="alert">{error}</p>}
      {!loaded ? (
        <p role="status">
          {pl ? "Wczytywanie multimediów…" : "Loading media…"}
        </p>
      ) : filtered.length === 0 ? (
        <p>
          {pl
            ? "Brak multimediów w tej kategorii."
            : "No media in this category."}
        </p>
      ) : (
        <>
          <section
            className="krysta-screenshots__grid"
            aria-label={pl ? "Galeria multimediów" : "Media gallery"}
          >
            {shown.map((s) => (
              <button
                key={s.id}
                type="button"
                className="krysta-screenshots__tile"
                onClick={() => {if(s.recording){closeClip();setClip(s.recording);}else setSelectedId(s.id);}}
              >
                <div className="krysta-screenshots__preview">
                  {s.recording? <>{s.recording.thumbnail?<img src={s.recording.thumbnail} alt={s.gameTitle} loading="lazy"/>:<Film size={32}/>}<span className="krysta-screenshots__video-mark"><Play size={15}/> {Math.floor(s.recording.duration/60)}:{String(Math.floor(s.recording.duration%60)).padStart(2,"0")}</span></>:<img src={toLocalScreenshotUrl(s.previewPath??s.path)} alt={s.gameTitle} loading="lazy"/>}
                </div>
                <strong title={s.gameTitle}>{s.gameTitle}</strong>
                <small className="krysta-screenshots__kind">
                  {s.kind==="recording"?(pl?"Nagranie":"Recording"):s.kind === "achievement"
                    ? pl
                      ? "Osiągnięcie"
                      : "Achievement"
                    : pl
                      ? "Zrzut z gry"
                      : "Game screenshot"}
                  {s.achievementNames.length
                    ? " · " + s.achievementNames.join(", ")
                    : ""}
                </small>
                <small>
                  {new Date(s.capturedAt).toLocaleString(i18n.language)}
                </small>
              </button>
            ))}
          </section>
        </>
      )}
      {filtered.length > shown.length && (
        <button
          className="krysta-screenshots__more"
          type="button"
          onClick={() => setLimit((n) => n + PAGE_SIZE)}
        >
          {pl ? "Pokaż więcej" : "Show more"} ({filtered.length - shown.length})
        </button>
      )}
      {clip&&<Modal visible large title={clip.game} description={new Date(clip.createdAt).toLocaleString(i18n.language)} onClose={closeClip}>
        <div className="krysta-screenshots__clip">
          {clipUrl?<><video controls src={clipUrl}/><RecordingTrimPanel key={clip.id} clip={{id:clip.id,url:clipUrl,game:clip.game,duration:clip.duration,audio:clip.audio}} onSaved={()=>void reload()}/></>:clip.thumbnail?<img src={clip.thumbnail} alt=""/>:null}
          <div className="krysta-screenshots__buttons">
            <button disabled={clipBusy} onClick={()=>void clipAction(()=>window.electron.krystaRecordingOpen(clip.id))}><Play size={16}/>{pl?"Odtwórz":"Play"}</button>
            <button disabled={clipBusy||!!clipUrl} onClick={()=>void editClip(clip)}>{pl?"Przytnij / edytuj":"Trim / edit"}</button>
            <button disabled={clipBusy} onClick={()=>setConfirmDelete(true)}>{pl?"Usuń":"Delete"}</button>
          </div>
          {confirmDelete&&<div className="krysta-screenshots__buttons"><span>{pl?"Usunąć nagranie?":"Delete recording?"}</span><button disabled={clipBusy} onClick={()=>void clipAction(async()=>{await window.electron.krystaRecordingDelete(clip.id);closeClip();})}>{pl?"Potwierdź":"Confirm"}</button><button onClick={()=>setConfirmDelete(false)}>{pl?"Anuluj":"Cancel"}</button></div>}
          {error&&<p role="alert">{error}</p>}
        </div>
      </Modal>}
      {activeIndex >= 0 && (
        <GalleryLightbox
          visible
          items={media}
          index={activeIndex}
          onClose={() => setSelectedId(null)}
          onNavigate={(i) => setSelectedId(media[i]?.id ?? null)}
          showFilmstrip={false}
          trapFocus
        />
      )}
    </main>
  );
}

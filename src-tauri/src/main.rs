#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod store;
mod steam;
mod hydra;
mod auth_window;
mod credentials;
mod migration;
mod library;
mod processes;
mod desktop;
mod catalogue_details;
mod news;
mod achievements;
mod steam_local;
mod steam_install;
mod google;
mod cloud;
mod hydra_recovery;
mod media;
#[cfg(windows)]
mod game_audio;
use serde_json::{json, Value};
use std::{sync::{Mutex, OnceLock}, path::PathBuf};
use tauri::{Emitter, Manager, State, WebviewWindow};
use tauri_plugin_deep_link::DeepLinkExt;
use store::Store;

struct Backend { store: Mutex<Store>, session_id: String, steam: steam::Catalogue, hydra: hydra::Hydra, processes: Mutex<processes::Processes>, selections: Mutex<desktop::Selections>, google: google::Google, cloud_busy: tokio::sync::Mutex<()>, media: media::Media }
type Result<T> = std::result::Result<T,String>;
fn err(e: impl std::fmt::Display) -> String { e.to_string() }
fn arg_str(args: &[Value], i: usize) -> Result<&str> {
    args.get(i).and_then(Value::as_str).ok_or_else(|| format!("Expected string argument {i}"))
}
fn namespace(args: &[Value], i: usize) -> Result<&str> {
    match args.get(i) {
        None | Some(Value::Null) => Ok(""),
        Some(Value::String(s)) => Ok(s),
        _ => Err("Invalid namespace".into()),
    }
}
fn encode_check(args: &[Value], i: usize, ns: &str, value: &Value) -> Result<()> {
    if !ns.is_empty() { return Ok(()); }
    match args.get(i).and_then(Value::as_str).unwrap_or("json") {
        "json" => Ok(()),
        "utf8" if value.is_string() || value.is_null() => Ok(()),
        _ => Err("Invalid value encoding".into()),
    }
}
fn data_command(store: &Store, channel: &str, args: &[Value]) -> Result<Value> {
    match channel {
        "leveldbGet" => {
            let ns=namespace(args,1)?;
            let value=store.get(ns,arg_str(args,0)?)?;
            encode_check(args,2,ns,&value)?;
            Ok(value)
        }
        "leveldbPut" => {
            let ns=namespace(args,2)?;
            let value=args.get(1).ok_or("Missing value")?;
            encode_check(args,3,ns,value)?;
            store.put(ns,arg_str(args,0)?,value)?;
            Ok(Value::Null)
        }
        "leveldbDel" => { store.del(namespace(args,1)?,arg_str(args,0)?)?; Ok(Value::Null) }
        "leveldbClear" => { store.clear(arg_str(args,0)?)?; Ok(Value::Null) }
        "leveldbValues" | "leveldbIterator" => store.list(arg_str(args,0)?,channel=="leveldbIterator"),
        // Active import tracking is not available until its native services are ported.
        "getActiveClassicsImport" | "getActiveRetroArchImport" => Ok(Value::Null),
        "getUserPreferences" => store.get("","userPreferences"),
        "updateUserPreferences" => store.update_preferences(args.first().ok_or("Missing preferences")?),
        _ => Err(format!("KRYSTA_NOT_MIGRATED: {channel}")),
    }
}

fn library_collection(value:Option<&Value>)->Result<&str>{
    match value{
        None|Some(Value::Null)|Some(Value::Bool(false))=>Ok("visible"),
        Some(Value::Bool(true))=>Ok("all"), // compatibility with previous startup diagnostic
        Some(Value::String(s)) if ["visible","hidden","all"].contains(&s.as_str())=>Ok(s),
        _=>Err("Invalid library collection".into()),
    }
}
#[cfg(test)]
mod contract_tests{
    use super::*;
    #[test]fn historical_library_tabs_match_contract(){
        for name in ["visible","hidden","all"]{
            assert_eq!(library_collection(Some(&json!(name))).unwrap(),name);
        }
        assert_eq!(library_collection(None).unwrap(),"visible");
        assert!(library_collection(Some(&json!("bogus"))).is_err());
    }
}

#[tauri::command]
async fn legacy_invoke(window: WebviewWindow, state: State<'_,Backend>, channel: String, args: Vec<Value>) -> Result<Value> {
    if window.label() != "main" { return Err("Untrusted window".into()); }
    if channel.starts_with("krysta:record")||matches!(channel.as_str(),"krysta:game-media-status"|"getPublishedScreenshotIdsForGame"|"getScreenshotInputStatus"|"getScreenshotsFolderPath"|"getScreenshotsPath"|"openScreenshotsFolder"|"getLocalScreenshots"|"getLocalScreenshotsForGame"|"countLocalScreenshotFilesForGame"|"deleteLocalScreenshot"){return media::handle(&window,&state,&channel,&args);}
    if channel.starts_with("krysta:cloud-")||channel.starts_with("krysta:save-folder-"){return cloud::handle(&window,&state,&channel,&args).await;}
    if channel == "krysta:game-news" { return news::read(&state,&args).await; }
    if channel == "krysta:game-watch-news-history" {
        let db=state.store.lock().map_err(err)?;return news::history(&db);
    }
    if matches!(channel.as_str(),"installGameOnSteam"|"uninstallGameOnSteam"|"isSteamAppExecutable"){
        let id=arg_str(&args,0)?;
        if channel=="isSteamAppExecutable"{return Ok(json!(steam_install::executable_matches(id,arg_str(&args,1)?)));}
        let _cloud_guard=state.cloud_busy.try_lock().map_err(|_|"Cloud operation in progress")?;
        if !state.processes.lock().map_err(err)?.owned_games().is_empty(){return Err("Close running games first".into());}
        let action=if channel=="installGameOnSteam"{"install"}else{"uninstall"};
        if action=="uninstall"{
            let win=window.clone();let approved=tauri::async_runtime::spawn_blocking(move||{
                #[cfg(windows)]{rfd::MessageDialog::new().set_title("Krysta — Steam").set_description("Przekazać odinstalowanie gry do klienta Steam? Steam usuwa pliki instalacji.").set_parent(&win).set_buttons(rfd::MessageButtons::YesNo).show()==rfd::MessageDialogResult::Yes}
                #[cfg(not(windows))]{let _=win;false}
            }).await.map_err(err)?;
            if !approved{return Ok(Value::Null);}
        }
        steam_install::action(id,action)?;
        return Ok(Value::Null);
    }
    if channel=="krysta:game-watch-get"||channel=="krysta:game-watch-check"{
        let shop=arg_str(&args,0)?;let id=arg_str(&args,1)?;
        if shop!="steam"{return if channel.ends_with("-get"){Ok(Value::Null)}else{Err("Only local Steam update state is migrated".into())};}
        let key=library::key(shop,id)?;
        if !state.processes.lock().map_err(err)?.owned_games().is_empty(){return Err("Close running games before checking updates".into());}
        let db=state.store.lock().map_err(err)?;
        let game=match library::game(&db,&key){Ok(g)=>g,Err(_) if channel.ends_with("-get")=>return Ok(Value::Null),Err(e)=>return Err(e)};
        let live=steam_install::status(id,game["executablePath"].as_str());
        let build=live.as_ref().and_then(|v|v["buildId"].as_str());
        return Ok(json!({"shop":"steam","id":id,"gameTitle":game["title"],"enabled":false,"override":"inherit","installedVersion":"","steamBuildId":build,"updateProvider":"steam","updateState":if let Some(v)=&live{if v["updateRequired"]==true{"required"}else{"not-reported"}}else{"unknown"},"updateCheckedAt":library::timestamp(),"downloadPercent":live.as_ref().map(|v|&v["downloadPercent"]),"lastChecked":library::timestamp()}));
    }
    if channel=="krysta:game-watch-open-client"||channel=="krysta:game-integrity"{
        let shop=arg_str(&args,0)?;let id=arg_str(&args,1)?;
        if shop!="steam"{return Err("Only the official Steam client integration is migrated".into());}
        let key=library::key(shop,id)?;
        let _cloud_guard=state.cloud_busy.try_lock().map_err(|_|"Cloud operation in progress")?;
        if !state.processes.lock().map_err(err)?.owned_games().is_empty(){return Err("Close running games first".into());}
        let game={let db=state.store.lock().map_err(err)?;library::game(&db,&key)?};
        if channel=="krysta:game-watch-open-client"{
            // Open the official details page only; no automatic update or
            // bypass of the original pre-update save backup requirement.
            steam_install::action(id,"details")?;return Ok(Value::Null);
        }
        let action=arg_str(&args,2)?;
        if action=="local"{
            let path=game["executablePath"].as_str().ok_or("Choose the game's executable first")?.to_owned();
            return tauri::async_runtime::spawn_blocking(move||steam_install::inspect_executable(&path)).await.map_err(err)?;
        }
        if action!="official"{return Err("Invalid verification action".into());}
        if steam_install::status(id,game["executablePath"].as_str()).is_none(){return Err("No matching Steam installation".into());}
        let win=window.clone();let approved=tauri::async_runtime::spawn_blocking(move||{
            #[cfg(windows)]{rfd::MessageDialog::new().set_title("Krysta — Steam").set_description("Uruchomić oficjalną weryfikację plików Steam? Steam może naprawić zmodyfikowane pliki gry. Krysta nie tworzy tutaj kopii zapisów.").set_parent(&win).set_buttons(rfd::MessageButtons::YesNo).show()==rfd::MessageDialogResult::Yes}
            #[cfg(not(windows))]{let _=win;false}
        }).await.map_err(err)?;
        if !approved{return Err("Steam verification cancelled".into());}
        steam_install::action(id,"validate")?;return Ok(json!({"mode":"official","provider":"Steam"}));
    }
    if channel == "getUnlockedAchievements" { return achievements::get(&state,&args).await; }
    if channel == "krysta:steam-live-catalogue" { return catalogue_details::page(&state,&args).await; }
    if channel == "getGameShopDetails" { return catalogue_details::game_details(&state,&args).await; }
    if channel == "getGameAssets" { return catalogue_details::game_assets(&state,&args).await; }
    if channel == "getGameStats" { return catalogue_details::game_stats(&state,&args).await; }
    if channel == "getCatalogueNames" { return catalogue_details::catalogue_names(&state,&args).await; }
    if channel == "openAuthWindow" {
        let language={
            let db=state.store.lock().map_err(err)?;
            db.get("","userPreferences")?["language"].as_str().unwrap_or("pl").to_string()
        };
        let result=auth_window::open(&window, &state.hydra, arg_str(&args,0)?,language).await;
        if result.is_err(){auth_window::status(window.app_handle(),"error","Nie udało się otworzyć logowania Hydra.");}
        return result.map(|_|Value::Null);
    }
    if channel == "getMe" {
        let me=state.hydra.me().await?;
        if !me.is_null()&&state.hydra.needs_library_sync().await{
            let app=window.app_handle().clone();
            tauri::async_runtime::spawn(auth_window::refresh_account_library(app));
        }
        return Ok(me);
    }
    if channel == "getRemoteLibrarySyncState" {return Ok(json!(state.hydra.library_syncing().await));}
    if channel == "getLibrary" || channel=="getHiddenLibrary" || channel=="getGameByObjectId" {
        // Match the original collection contract, including the hidden tab.
        // Merge before applying visibility so a remote duplicate cannot undo
        // the local record's concealed state.
        let mut rows={
            let db=state.store.lock().map_err(err)?;
            db.library(true)?.as_array().cloned().unwrap_or_default()
        };
        let remote=state.hydra.remote_library(true).await;
        let mut known=rows.iter().filter_map(|row|row["id"].as_str().map(str::to_owned)).collect::<std::collections::HashSet<_>>();
        rows.extend(remote.into_iter().filter(|row|row["id"].as_str().is_some_and(|id|known.insert(id.to_owned()))));
        if channel=="getGameByObjectId" {
            let key=format!("{}:{}",arg_str(&args,0)?,arg_str(&args,1)?);
            return Ok(rows.into_iter().find(|row|row["id"].as_str()==Some(key.as_str())).unwrap_or(Value::Null));
        }
        let collection=if channel=="getHiddenLibrary"{"hidden"}else{library_collection(args.first())?};
        rows.retain(|row|collection=="all"||(row["isConcealed"].as_bool().unwrap_or(false)==(collection=="hidden")));
        return Ok(Value::Array(rows));
    }
    if channel == "showOpenDialog" {
        let options=args.first().cloned().ok_or("Missing dialog options")?;
        let owner=window.clone();
        let paths=tauri::async_runtime::spawn_blocking(move||desktop::choose(owner,options)).await.map_err(err)??;
        state.selections.lock().map_err(err)?.remember(&paths);
        return Ok(desktop::dialog_response(&paths));
    }
    if channel == "getGamesRunning" || channel=="getGameLauncherStatuses" {
        let (changed,value)={
            let mut games=state.processes.lock().map_err(err)?;
            let db=state.store.lock().map_err(err)?;
            let changed=games.refresh(&db,false)?;
            let value=if channel=="getGamesRunning"{games.rows()}else{games.statuses(&library::key(arg_str(&args,0)?,arg_str(&args,1)?)?)};
            (changed,value)
        };
        if changed{window.emit("on-library-batch-complete",json!([])).map_err(err)?;}
        return Ok(value);
    }
    if channel == "openGame" || channel=="closeGame" {
        let _cloud_guard=state.cloud_busy.try_lock().map_err(|_|"Cloud operation in progress; wait before launching a game")?;
        let key=library::key(arg_str(&args,0)?,arg_str(&args,1)?)?;
        if channel=="openGame"{cloud::before_launch(&window,&state,&key).await?;}
        let rows={
            let mut games=state.processes.lock().map_err(err)?;
            let db=state.store.lock().map_err(err)?;
            if channel=="openGame"{
                if args.get(4).is_some_and(|v|!v.is_null()){return Err("Managed store launch is not yet migrated".into());}
                games.start(&db,&key,arg_str(&args,2)?,args.get(3).and_then(Value::as_str))?;
            }else{games.close(&db,&key)?;}
            games.rows()
        };
        window.emit("on-games-running",json!([rows])).map_err(err)?;
        window.emit("on-library-batch-complete",json!([])).map_err(err)?;
        if channel=="openGame"{window.emit("game-launcher-status",json!([{"gameKey":key,"status":"game_started","detail":null}])).map_err(err)?;}
        return Ok(Value::Null);
    }
    if channel=="getGameReviewPlaytime" {
        let key=library::key(arg_str(&args,0)?,arg_str(&args,1)?)?;
        let local={let db=state.store.lock().map_err(err)?;db.get("games",&key)?};
        if local.is_object(){return Ok(json!(library::displayed_playtime(&local)));}
        let remote=state.hydra.remote_library(true).await;
        return Ok(json!(remote.iter().find(|row|row["id"].as_str()==Some(key.as_str())).map(library::displayed_playtime).unwrap_or_default()));
    }
    if channel=="openGameExecutablePath" {
        let key=library::key(arg_str(&args,0)?,arg_str(&args,1)?)?;
        let path={let db=state.store.lock().map_err(err)?;library::game(&db,&key)?["executablePath"].as_str().map(str::to_owned).ok_or("Najpierw wybierz plik EXE gry")?};
        desktop::reveal_executable(&path)?;
        return Ok(Value::Null);
    }
    if channel=="verifyExecutablePathInUse" {
        let db=state.store.lock().map_err(err)?;
        return library::find_by_path(&db,arg_str(&args,0)?,None);
    }
    if channel=="getExecutablePickerPath" {
        let key=library::key(arg_str(&args,0)?,arg_str(&args,1)?)?;
        let db=state.store.lock().map_err(err)?;
        let game=db.get("games",&key)?;
        let folder=game["executablePath"].as_str().and_then(|path|std::path::Path::new(path).parent())
            .filter(|p|p.is_dir()).map(|p|p.to_string_lossy().to_string());
        return Ok(json!(folder));
    }
    if channel=="getGameArtworkSelection" {
        let key=library::key(arg_str(&args,0)?,arg_str(&args,1)?)?;
        let db=state.store.lock().map_err(err)?;
        return db.get("artworkSelection",&key);
    }
    if channel=="getGameLaunchProtonVersion" {
        #[cfg(windows)] {return Ok(Value::Null);}
    }
    if matches!(channel.as_str(),"addCustomGameToLibrary"|"addGameToLibrary"|"updateCustomGame"|
            "addGameToFavorites"|"removeGameFromFavorites"|"toggleGamePin"|"setGameVisibility"|
            "updateExecutablePath"|"updateLaunchOptions"|"changeGamePlayTime"|"resetGamePlayTime"|"removeGameFromLibrary"){
        let key=if channel=="addCustomGameToLibrary"{None}else if channel=="updateCustomGame"{
            let params=args.first().ok_or("Missing game parameters")?;
            Some(library::key(params["shop"].as_str().ok_or("Missing shop")?,params["objectId"].as_str().ok_or("Missing id")?)?)
        }else{Some(library::key(arg_str(&args,0)?,arg_str(&args,1)?)?)};
        let remote_exists=if let Some(key)=&key{
            state.hydra.remote_library(true).await.iter().any(|row|row["id"].as_str()==Some(key.as_str()))
        }else{false};
        let selection_arg=if channel=="addCustomGameToLibrary"{args.get(1)}else if channel=="updateExecutablePath"{args.get(2)}else{None};
        let selected=if let Some(path)=selection_arg.and_then(Value::as_str){
            state.selections.lock().map_err(err)?.contains(path)
        }else{false};
        let result={
            let mut games=state.processes.lock().map_err(err)?;
            let db=state.store.lock().map_err(err)?;
            games.refresh(&db,false)?;
            let running=key.as_ref().is_some_and(|key|games.running(key));
            match channel.as_str(){
                "addCustomGameToLibrary"=>library::add_custom(&db,&args,selected)?,
                "addGameToLibrary"=>library::add_catalogue(&db,&args,remote_exists)?,
                "updateCustomGame"=>library::rename_custom(&db,args.first().ok_or("Missing game parameters")?,remote_exists)?,
                _=>library::edit(&db,&channel,&args,selected,remote_exists,running)?,
            }
        };
        window.emit("on-library-batch-complete",json!([])).map_err(err)?;
        return Ok(result);
    }
    if channel == "signOut" {
        state.hydra.signout().await?;
        window.emit("on-signout",json!([])).map_err(err)?;
        window.emit("on-library-batch-complete",json!([])).map_err(err)?;
        return Ok(Value::Null);
    }
    if channel == "closeAuthWindow" || channel == "minimizeAuthWindow" {
        if let Some(auth)=window.app_handle().get_webview_window("hydra-auth") {
            if channel=="closeAuthWindow"{auth.close().map_err(err)?;}else{auth.minimize().map_err(err)?;}
        }
        return Ok(Value::Null);
    }
    if channel == "krysta:legacy-profiles" {
        return Ok(migration::candidates(&window.path().data_dir().map_err(err)?));
    }
    if channel == "krysta:import-legacy" {
        let path=migration::selected_path(&window.path().data_dir().map_err(err)?,arg_str(&args,0)?)?;
        let rows=tauri::async_runtime::spawn_blocking(move||migration::read_legacy(&path)).await.map_err(err)??;
        let result={let db=state.store.lock().map_err(err)?;db.import_legacy(&rows)?};
        window.emit("on-library-batch-complete",json!([])).map_err(err)?;
        let prefs={let db=state.store.lock().map_err(err)?;db.get("","userPreferences")?};
        window.emit("on-user-preferences-updated",json!([prefs])).map_err(err)?;
        return Ok(result);
    }
    if channel == "hydraApiCall" { return state.hydra.call(args.first().ok_or("Missing Hydra API payload")?).await; }
    if channel == "krysta:boot-report" {
        let stage=arg_str(&args,0)?;
        if !["bridge-ready","ready","failed"].contains(&stage){return Err("Invalid startup stage".into());}
        report(stage,args.get(1).cloned().unwrap_or(Value::Null));
        return Ok(Value::Null);
    }
    match channel.as_str() {
        "ping" => Ok(json!("pong")),
        "getVersion" => Ok(json!(env!("CARGO_PKG_VERSION"))),
        "isStaging" => Ok(json!(state.hydra.is_staging())),
        "getAppSessionId" => Ok(json!(state.session_id.as_str())),
        "getDefaultDownloadsPath" => Ok(json!(window.path().download_dir().map_err(err)?.to_string_lossy())),
        "isMainWindowOpen" => Ok(json!(true)),
        "isMainWindowMaximized" => Ok(json!(window.is_maximized().map_err(err)?)),
        "minimizeMainWindow" => { window.minimize().map_err(err)?; Ok(Value::Null) }
        "closeMainWindow" => { window.close().map_err(err)?; Ok(Value::Null) }
        "openMainWindow" => { window.show().map_err(err)?; window.set_focus().map_err(err)?; Ok(Value::Null) }
        "toggleMaximizeMainWindow" => {
            if window.is_maximized().map_err(err)? { window.unmaximize().map_err(err)?; }
            else { window.maximize().map_err(err)?; }
            Ok(Value::Null)
        }
        _ => {
            let result = {
                let db=state.store.lock().map_err(err)?;
                data_command(&db,&channel,&args)?
            };
            if channel=="updateUserPreferences" {
                window.emit("on-user-preferences-updated",json!([result])).map_err(err)?;
            }
            Ok(if channel=="updateUserPreferences" { Value::Null } else { result })
        }
    }
}

// Checkpoint the owned child processes periodically without scanning or
// terminating unrelated system processes. Preserve DB/process lock ordering.
fn process_snapshot(app:&tauri::AppHandle,force:bool)->Result<(bool,Value)>{
    let state=app.state::<Backend>();
    let mut processes=state.processes.lock().map_err(err)?;
    let db=state.store.lock().map_err(err)?;
    let changed=processes.refresh(&db,force)?;
    Ok((changed,processes.rows()))
}
fn monitor_processes(app:tauri::AppHandle){
    std::thread::spawn(move||{
        let mut previously_active=false;
        loop{
            std::thread::sleep(std::time::Duration::from_secs(1));
            if let Ok((changed,rows))=process_snapshot(&app,false){
                let active=rows.as_array().is_some_and(|rows|!rows.is_empty());
                if active||previously_active||changed{
                    if let Some(window)=app.get_webview_window("main"){
                        let _=window.emit("on-games-running",json!([rows]));
                        if changed{let _=window.emit("on-library-batch-complete",json!([]));}
                    }
                }
                previously_active=active;
            }
        }
    });
}
static REPORT: OnceLock<PathBuf> = OnceLock::new();
fn report(stage:&str,detail:Value){
    if let Some(path)=REPORT.get() {
        let value=json!({"stage":stage,"detail":detail});
        let _=std::fs::write(path,value.to_string());
    }
}
fn main() {
    if let Some(path)=std::env::var_os("KRYSTA_SMOKE_REPORT_PATH"){let _=REPORT.set(PathBuf::from(path));}
    report("native-start",Value::Null);
    std::panic::set_hook(Box::new(|_|report("native-panic",json!("Native panic"))));
    let result=tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app,argv,_cwd|{
            for argument in argv.iter().filter(|argument|argument.starts_with("hydralauncher://")){
                auth_window::handle_deep_link(app,argument);
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            // Different application identifier and DB file: never open, migrate,
            // or overwrite the user's existing Electron profile in a preview.
            let folder=app.path().app_data_dir()?;
            std::fs::create_dir_all(&folder)?;
            let _=REPORT.set(folder.join("startup-status.json"));
            report("native-setup",Value::Null);
            let store=Store::open(&folder.join("migration-preview.sqlite3"))
                .map_err(std::io::Error::other)?;
            app.manage(Backend { store: Mutex::new(store), session_id: uuid::Uuid::new_v4().to_string(), steam: steam::Catalogue::new().map_err(std::io::Error::other)?, hydra: hydra::Hydra::new().map_err(std::io::Error::other)?, processes: Mutex::new(processes::Processes::default()), selections: Mutex::new(desktop::Selections::default()), google: google::Google::new().map_err(std::io::Error::other)?, cloud_busy: tokio::sync::Mutex::new(()), media: media::Media::default() });
            let app_handle=app.handle().clone();
            app.deep_link().on_open_url(move|event|{
                for url in event.urls(){auth_window::handle_deep_link(&app_handle,url.as_str());}
            });
            // Build after managed state exists; first IPC cannot race setup.
            let config=app.config().app.windows.iter().find(|w|w.label=="main").ok_or_else(||std::io::Error::other("Missing main window config"))?;
            report("creating-window",Value::Null);
            tauri::WebviewWindowBuilder::from_config(app,config)?.build()?;
            monitor_processes(app.handle().clone());
            catalogue_details::start_daily_refresh(app.handle().clone());
            media::start(app.handle().clone());
            achievements::start_watch(app.handle().clone());
            cloud::start_worker(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window,event| {
            if window.label()=="main" && matches!(event,tauri::WindowEvent::CloseRequested{..}){let _=process_snapshot(window.app_handle(),true);}
            if let tauri::WindowEvent::Resized(_) = event {
                if window.label()=="main" {
                    if let Ok(max)=window.is_maximized() {
                        let _ = window.emit("on-window-maximize-change",json!([max]));
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![legacy_invoke])
        .run(tauri::generate_context!());
    if let Err(error)=result {
        report("native-error",json!(error.to_string()));
        eprintln!("Krysta native startup failed: {error}");
        std::process::exit(1);
    }
}

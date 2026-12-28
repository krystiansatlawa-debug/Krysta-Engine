#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod store;
mod steam;
mod hydra;
mod auth_window;
mod credentials;
mod migration;
use serde_json::{json, Value};
use std::{sync::{Mutex, OnceLock}, path::PathBuf};
use tauri::{Emitter, Manager, State, WebviewWindow};
use store::Store;

struct Backend { store: Mutex<Store>, session_id: String, steam: steam::Catalogue, hydra: hydra::Hydra }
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
    if channel == "krysta:steam-live-catalogue" { return state.steam.page(&args).await; }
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
    if channel == "getLibrary" || channel=="getGameByObjectId" {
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
        let collection=library_collection(args.first())?;
        rows.retain(|row|collection=="all"||(row["isConcealed"].as_bool().unwrap_or(false)==(collection=="hidden")));
        return Ok(Value::Array(rows));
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
        .setup(|app| {
            // Different application identifier and DB file: never open, migrate,
            // or overwrite the user's existing Electron profile in a preview.
            let folder=app.path().app_data_dir()?;
            std::fs::create_dir_all(&folder)?;
            let _=REPORT.set(folder.join("startup-status.json"));
            report("native-setup",Value::Null);
            let store=Store::open(&folder.join("migration-preview.sqlite3"))
                .map_err(std::io::Error::other)?;
            app.manage(Backend { store: Mutex::new(store), session_id: uuid::Uuid::new_v4().to_string(), steam: steam::Catalogue::new().map_err(std::io::Error::other)?, hydra: hydra::Hydra::new().map_err(std::io::Error::other)? });
            // Build after managed state exists; first IPC cannot race setup.
            let config=app.config().app.windows.iter().find(|w|w.label=="main").ok_or_else(||std::io::Error::other("Missing main window config"))?;
            report("creating-window",Value::Null);
            tauri::WebviewWindowBuilder::from_config(app,config)?.build()?;
            Ok(())
        })
        .on_window_event(|window,event| {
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

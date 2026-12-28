// The external login page gets no main-window capability, Node integration,
// token IPC or access to the local database. Accept callbacks only from the
// dedicated auth window after navigation to the configured HTTPS auth origin.
use crate::{Backend,hydra::Hydra};
use std::sync::{Arc,atomic::{AtomicBool,Ordering}};
use tauri::{Emitter,Manager,WebviewUrl,WebviewWindow,WebviewWindowBuilder};
use serde_json::json;
use reqwest::Url;
type Result<T>=std::result::Result<T,String>;
const FALLBACK:&str="https://auth.hydra.losbroxas.org";
pub async fn open(main:&WebviewWindow,hydra:&Hydra,page:&str,language:String)->Result<()> {
    if !["/","/update-email","/update-password"].contains(&page){return Err("Invalid Hydra auth page".into());}
    let base=option_env!("MAIN_VITE_AUTH_URL").filter(|s|!s.trim().is_empty()).unwrap_or(FALLBACK);
    let origin=Url::parse(base).map_err(|_|"Invalid Hydra auth configuration")?;
    if origin.scheme()!="https"||origin.host_str().is_none()||!origin.username().is_empty()||origin.password().is_some()||origin.query().is_some()||origin.fragment().is_some(){return Err("Invalid Hydra auth configuration".into());}
    let mut url=Url::parse(&format!("{}{}",base.trim_end_matches('/'),page)).map_err(|_|"Invalid Hydra auth URL")?;
    if url.origin()!=origin.origin(){return Err("Invalid Hydra auth origin".into());}
    let token=if page!="/"{Some(hydra.account_token().await?)}else{None};
    url.query_pairs_mut().append_pair("lng",&language);
    if let Some(token)=token{url.query_pairs_mut().append_pair("token",&token);}
    if let Some(existing)=main.app_handle().get_webview_window("hydra-auth"){
        existing.set_focus().map_err(|e|e.to_string())?;
        return Ok(());
    }
    let generation=hydra.begin_signin().await;
    let app=main.app_handle().clone();
    let trusted=Arc::new(AtomicBool::new(true));
    let handled=Arc::new(AtomicBool::new(false));
    let login=page=="/";
    WebviewWindowBuilder::new(main.app_handle(),"hydra-auth",WebviewUrl::External(url))
        .title("Krysta — Hydra").inner_size(540.0,720.0).resizable(true)
        .on_navigation(move |next|{
            if next.scheme()=="hydralauncher"{
                let accepted=trusted.load(Ordering::Acquire)&&
                    ((login&&next.host_str()==Some("auth"))||(!login&&next.host_str()==Some("update-account")));
                if accepted && !handled.swap(true,Ordering::AcqRel){
                    let app=app.clone();let next=next.clone();
                    tauri::async_runtime::spawn(async move{
                        let state=app.state::<Backend>();
                        let result=if login{state.hydra.finish_signin(&next,generation).await}else{Ok(())};
                        match result{
                            Ok(())=>{
                                if let Some(main)=app.get_webview_window("main"){let _=main.emit(if login{"on-signin"}else{"on-account-updated"},json!([]));}
                                if let Some(window)=app.get_webview_window("hydra-auth"){let _=window.close();}
                                if login{
                                    if let Some(main)=app.get_webview_window("main"){let _=main.emit("on-remote-library-sync-state",json!([true]));}
                                    let synced=state.hydra.refresh_library().await.is_ok();
                                    if let Some(main)=app.get_webview_window("main"){
                                        let _=main.emit("on-remote-library-sync-state",json!([false]));
                                        if synced{let _=main.emit("on-library-batch-complete",json!([]));}
                                    }
                                }
                            }
                            Err(_)=>{
                                if let Some(window)=app.get_webview_window("hydra-auth"){let _=window.set_title("Krysta — logowanie nie powiodło się; zamknij okno i spróbuj ponownie");}
                            }
                        }
                    });
                }
                return false;
            }
            if next.scheme()!="https"{return false;}
            trusted.store(next.origin()==origin.origin(),Ordering::Release);
            true
        })
        .build().map_err(|e|e.to_string())?;
    Ok(())
}

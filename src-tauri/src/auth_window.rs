// Auth windows have no main-window capability. Only accept custom callbacks
// from this isolated flow after navigation to the configured HTTPS auth origin.
use crate::{Backend,hydra::Hydra};
use std::sync::{Arc,Mutex,OnceLock,atomic::{AtomicBool,AtomicUsize,Ordering}};
use tauri::{AppHandle,Emitter,Manager,WebviewUrl,WebviewWindow,WebviewWindowBuilder,Wry};
use tauri::webview::NewWindowResponse;
use serde_json::json;
use reqwest::Url;
type Result<T>=std::result::Result<T,String>;
static PENDING_LOGIN:OnceLock<Mutex<Option<(u64,String)>>>=OnceLock::new();
fn pending_login()->&'static Mutex<Option<(u64,String)>>{PENDING_LOGIN.get_or_init(||Mutex::new(None))}
const FALLBACK:&str="https://auth.hydra.losbroxas.org";

#[derive(Clone)]
struct Flow{
    app:AppHandle,
    origin:Url,
    login:bool,
    generation:u64,
    handled:Arc<AtomicBool>,
    popups:Arc<AtomicUsize>,
    state:Option<String>,
}
fn callback_allowed(next:&Url,login:bool,trusted:bool,expected_state:Option<&str>)->bool{
    let state_matches=expected_state.is_some_and(|expected|next.query_pairs().any(|(key,value)|key=="state"&&value==expected));
    trusted&&next.scheme()=="hydralauncher"&&matches!(next.path(),""|"/")&&
       ((login&&next.host_str()==Some("auth")&&state_matches)||(!login&&next.host_str()==Some("update-account")))
}
pub fn status(app:&AppHandle,stage:&str,message:&str){
    if let Some(main)=app.get_webview_window("main"){let _=main.emit("krysta-auth-status",json!([{"stage":stage,"message":message}]));}
}
pub async fn refresh_account_library(app:AppHandle){
    let state=app.state::<Backend>();
    if !state.hydra.needs_library_sync().await{return;}
    if let Some(main)=app.get_webview_window("main"){let _=main.emit("on-remote-library-sync-state",json!([true]));}
    let result=state.hydra.refresh_library().await;
    if let Some(main)=app.get_webview_window("main"){
        let _=main.emit("on-remote-library-sync-state",json!([false]));
        if result.is_ok(){let _=main.emit("on-library-batch-complete",json!([]));}
    }
    if result.is_err(){status(&app,"error","Nie udało się pobrać biblioteki konta Hydra. Spróbuj ponownie po sprawdzeniu połączenia.");}
}
impl Flow{
    fn callback(&self,next:&Url,trusted:bool)->bool{
        if next.scheme()!="hydralauncher"{return false;}
        if !callback_allowed(next,self.login,trusted,self.state.as_deref()) {
            status(&self.app,"error","Odrzucono nieprawidłowy callback logowania Hydra.");
            return true;
        }
        if self.handled.swap(true,Ordering::AcqRel){return true;}
        let flow=self.clone();let next=next.clone();
        status(&self.app,"verifying","Hydra: weryfikowanie konta…");
        tauri::async_runtime::spawn(async move{
            let state=flow.app.state::<Backend>();
            let result=if flow.login{state.hydra.finish_signin(&next,flow.generation).await}else{Ok(true)};
            match result{
                Ok(saved)=>{
                    if let Some(main)=flow.app.get_webview_window("main"){let _=main.emit(if flow.login{"on-signin"}else{"on-account-updated"},json!([]));}
                    for (label,window) in flow.app.webview_windows(){
                        if label=="hydra-auth"||label.starts_with("hydra-auth-popup-"){let _=window.close();}
                    }
                    status(&flow.app,"success",if saved{"Hydra: konto zweryfikowane."}else{"Hydra: zalogowano, ale nie udało się zapisać sesji w Windows. Po restarcie zaloguj się ponownie."});
                    if flow.login{refresh_account_library(flow.app.clone()).await;}
                }
                Err(error)=>{
                    // Fixed messages only, never URL, token or server body.
                    let message=if error.contains("HTTP 401") {"Hydra odrzuciła sesję. Zaloguj się ponownie."}
                    else if error.contains("connection")||error.contains("timeout"){"Nie udało się połączyć z API Hydra."}
                    else if error.contains("magazynu"){"Nie można zapisać sesji w magazynie poświadczeń Windows."}
                    else{"Nie udało się zweryfikować logowania Hydra."};
                    status(&flow.app,"error",message);
                    if let Some(window)=flow.app.get_webview_window("hydra-auth"){let _=window.set_title(&format!("Krysta — {message}"));}
                    flow.handled.store(false,Ordering::Release);
                }
            }
        });
        true
    }
    fn attach<'a>(&self,builder:WebviewWindowBuilder<'a,Wry,AppHandle<Wry>>,initial_trusted:bool)->WebviewWindowBuilder<'a,Wry,AppHandle<Wry>>{
        let trusted=Arc::new(AtomicBool::new(initial_trusted));
        let nav=self.clone();let state=trusted.clone();
        let popup=self.clone();let opener=trusted.clone();
        builder.on_navigation(move|next|{
            if nav.callback(next,state.load(Ordering::Acquire)){return false;}
            if next.scheme()=="about"&&next.as_str()=="about:blank"{return true;}
            if next.scheme()!="https"{return false;}
            state.store(next.origin()==nav.origin.origin(),Ordering::Release);
            true
        }).on_new_window(move|next,features|{
            if popup.callback(&next,opener.load(Ordering::Acquire)){return NewWindowResponse::Deny;}
            if next.scheme()!="https"&&next.as_str()!="about:blank"{return NewWindowResponse::Deny;}
            let n=popup.popups.fetch_add(1,Ordering::AcqRel);
            if n>=8{return NewWindowResponse::Deny;}
            let label=format!("hydra-auth-popup-{}-{n}",popup.generation);
            // Share the opener WebView2 environment so OAuth cookies and
            // window.opener callbacks work; attach the same navigation guard.
            let builder=WebviewWindowBuilder::new(&popup.app,label,WebviewUrl::External("about:blank".parse().unwrap()))
                .window_features(features).title("Krysta — Hydra").inner_size(600.0,720.0);
            let initially_trusted=next.origin()==popup.origin.origin() ||
                (next.as_str()=="about:blank"&&opener.load(Ordering::Acquire));
            match popup.attach(builder,initially_trusted).build(){
                Ok(window)=>NewWindowResponse::Create{window},
                Err(_)=>{status(&popup.app,"error","Nie można otworzyć dodatkowego okna logowania.");NewWindowResponse::Deny}
            }
        })
    }
}
pub fn handle_deep_link(app:&AppHandle,url:&str){
    let Ok(next)=Url::parse(url) else{return;};
    if next.scheme()!="hydralauncher"||next.host_str()!=Some("auth")||!matches!(next.path(),""|"/"){return;}
    let supplied=next.query_pairs().find(|(key,_)|key=="state").map(|(_,value)|value.into_owned());
    let pending={
        let Ok(mut slot)=pending_login().lock() else{return;};
        match slot.as_ref(){
            Some((_,expected)) if supplied.as_deref()==Some(expected.as_str())=>slot.take(),
            _=>None,
        }
    };
    let Some((generation,state))=pending else{
        status(app,"error","Link logowania Hydra wygasł lub jest nieprawidłowy. Otwórz logowanie ponownie w Krystcie.");
        return;
    };
    let Ok(origin)=Url::parse(FALLBACK) else{return;};
    let flow=Flow{app:app.clone(),origin,login:true,generation,handled:Arc::new(AtomicBool::new(false)),popups:Arc::new(AtomicUsize::new(0)),state:Some(state)};
    flow.callback(&next,true);
}
pub async fn open(main:&WebviewWindow,hydra:&Hydra,page:&str,language:String)->Result<()> {
    if !["/","/update-email","/update-password"].contains(&page){return Err("Invalid Hydra auth page".into());}
    let base=option_env!("MAIN_VITE_AUTH_URL").filter(|s|!s.trim().is_empty()).unwrap_or(FALLBACK);
    let origin=Url::parse(base).map_err(|_|"Invalid Hydra auth configuration")?;
    if origin.scheme()!="https"||origin.host_str().is_none()||!origin.username().is_empty()||origin.password().is_some()||origin.query().is_some()||origin.fragment().is_some(){return Err("Invalid Hydra auth configuration".into());}
    let mut url=Url::parse(&format!("{}{}",base.trim_end_matches('/'),page)).map_err(|_|"Invalid Hydra auth URL")?;
    if url.origin()!=origin.origin(){return Err("Invalid Hydra auth origin".into());}
    if let Some(existing)=main.app_handle().get_webview_window("hydra-auth"){
        existing.set_focus().map_err(|e|e.to_string())?;
        return Ok(());
    }
    let token=if page!="/"{Some(hydra.account_token().await?)}else{None};
    url.query_pairs_mut().append_pair("lng",&language);
    if let Some(token)=token{url.query_pairs_mut().append_pair("token",&token);}
    let generation=hydra.begin_signin().await;
    if page=="/"{
        let state=uuid::Uuid::new_v4().simple().to_string();
        url.query_pairs_mut().append_pair("return_to",&format!("hydralauncher://auth?state={state}"));
        *pending_login().lock().map_err(|_|"Hydra login state unavailable")?=Some((generation,state));
        status(main.app_handle(),"opening","Hydra: otwieranie logowania w przeglądarce…");
        let target=url.to_string();
        let opened=tauri::async_runtime::spawn_blocking(move||open::that(target)).await.map_err(|e|e.to_string())?;
        if let Err(error)=opened{
            *pending_login().lock().map_err(|_|"Hydra login state unavailable")?=None;
            return Err(format!("Nie udało się otworzyć przeglądarki: {error}"));
        }
        return Ok(());
    }
    let flow=Flow{app:main.app_handle().clone(),origin,login:false,generation,handled:Arc::new(AtomicBool::new(false)),popups:Arc::new(AtomicUsize::new(0)),state:None};
    status(&flow.app,"opening","Hydra: otwieranie okna konta…");
    let builder=WebviewWindowBuilder::new(main.app_handle(),"hydra-auth",WebviewUrl::External(url))
        .title("Krysta — Hydra").inner_size(540.0,720.0).resizable(true);
    flow.attach(builder,true).build().map_err(|e|e.to_string())?;
    Ok(())
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn callbacks_require_trusted_page_and_matching_flow(){
        let login=Url::parse("hydralauncher://auth?state=expected&payload=test").unwrap();
        let update=Url::parse("hydralauncher://update-account").unwrap();
        assert!(callback_allowed(&login,true,true,Some("expected")));
        assert!(!callback_allowed(&login,true,false,Some("expected")));
        assert!(!callback_allowed(&login,true,true,Some("different")));
        assert!(!callback_allowed(&login,true,true,None));
        assert!(!callback_allowed(&login,false,true,None));
        assert!(callback_allowed(&update,false,true,None));
        assert!(!callback_allowed(&Url::parse("hydralauncher://auth/other?state=expected").unwrap(),true,true,Some("expected")));
    }
}

// Hydra transport with a session confined to Rust. Never expose tokens to React.
use reqwest::{Client, Url, Method};
use crate::credentials::Credentials;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use tokio::sync::Mutex;
use std::time::{SystemTime,UNIX_EPOCH};
use serde_json::{json, Value};
use std::time::Duration;
type Result<T> = std::result::Result<T,String>;
const FALLBACK_API: &str = "https://hydra-api-us-east-1.losbroxas.org";
const MAX_RESPONSE: usize = 8 * 1024 * 1024;

#[derive(Clone)]
struct Session { access: String, refresh: String, expires: u64, profile: Value }
struct AuthState { generation: u64, session: Option<Session>, remote: Vec<Value>, restore_attempted: bool, library_synced: bool, library_syncing: bool }
pub struct Hydra { client: Client, base: Url, auth: Mutex<AuthState>, credentials: Credentials }
fn seconds()->u64 {SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()}
fn session_from_payload(data:&Value)->Result<Session>{
    let access=data["accessToken"].as_str().filter(|s|!s.is_empty()&&s.len()<16384).ok_or("Invalid Hydra callback")?;
    let refresh=data["refreshToken"].as_str().filter(|s|!s.is_empty()&&s.len()<16384).ok_or("Invalid Hydra callback")?;
    let expiry=data["expiresIn"].as_u64().filter(|n|*n>0&&*n<=31_536_000).ok_or("Invalid Hydra callback expiry")?;
    Ok(Session{access:access.into(),refresh:refresh.into(),expires:seconds().saturating_add(expiry).saturating_sub((expiry/2).min(60)),profile:Value::Null})
}
fn callback_payload(url:&Url)->Result<Value>{
    if url.scheme()!="hydralauncher"||url.host_str()!=Some("auth")||!matches!(url.path(),""|"/") {return Err("Invalid Hydra sign-in callback".into());}
    let raw=url.query_pairs().find(|(k,_)|k=="payload").map(|(_,v)|v.into_owned()).ok_or("Missing Hydra sign-in payload")?;
    if raw.len()>65536{return Err("Hydra sign-in payload too large".into());}
    let decoded=STANDARD.decode(raw.replace(' ',"+")).map_err(|_|"Invalid Hydra sign-in payload")?;
    serde_json::from_slice(&decoded).map_err(|_|"Invalid Hydra sign-in payload".into())
}
fn active_subscription(profile:&Value)->bool{
    profile["subscription"]["expiresAt"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok()).is_some_and(|date|date.timestamp()>seconds() as i64)
}
impl Hydra {
    pub fn new() -> Result<Self> {
        let endpoint=option_env!("MAIN_VITE_API_URL").filter(|s|!s.trim().is_empty()).unwrap_or(FALLBACK_API);
        let base=Url::parse(endpoint).map_err(|_|"Invalid Hydra API configuration".to_string())?;
        if base.scheme()!="https" || base.host_str().is_none() || !base.username().is_empty() || base.password().is_some() || base.query().is_some() || base.fragment().is_some() {return Err("Invalid Hydra API configuration".into());}
        let client=Client::builder().user_agent(concat!("Hydra Launcher v",env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(20)).redirect(reqwest::redirect::Policy::none())
            .build().map_err(|e|e.to_string())?;
        let credentials=Credentials::new(base.as_str())?;
        Ok(Self{client,base,credentials,auth:Mutex::new(AuthState{generation:0,session:None,remote:Vec::new(),restore_attempted:false,library_synced:false,library_syncing:false})})
    }
    pub fn is_staging(&self)->bool { self.base.as_str().contains("staging") }
    pub async fn begin_signin(&self)->u64 {
        let mut auth=self.auth.lock().await;auth.generation+=1;auth.library_syncing=false;auth.generation
    }
    pub async fn finish_signin(&self,url:&Url,generation:u64)->Result<bool> {
        let data=callback_payload(url)?;
        let mut session=session_from_payload(&data)?;
        let profile=self.profile_for(&session.access).await?;
        if profile["id"].as_str().filter(|s|!s.is_empty()).is_none(){return Err("Hydra returned invalid account".into());}
        session.profile=profile;
        let mut auth=self.auth.lock().await;
        if auth.generation!=generation{return Err("Hydra sign-in superseded".into());}
        let saved=self.credentials.save(&session.refresh).is_ok();
        if !saved{self.credentials.clear()?;}
        auth.restore_attempted=true;
        auth.remote.clear();auth.library_synced=false;auth.library_syncing=false;auth.session=Some(session);Ok(saved)
    }
    async fn profile_for(&self,token:&str)->Result<Value>{
        self.request(&json!({"method":"get","url":"/profile/me"}),Some(token)).await
    }
    pub async fn me(&self)->Result<Value>{
        let mut auth=self.auth.lock().await;
        let result=match self.ensure_session(&mut auth).await {
            Ok(session)=>self.profile_for(&session.access).await,
            Err(e) if e=="user not logged in"=>return Ok(Value::Null),
            Err(e)=>return Err(e),
        };
        match result {
            Ok(profile)=>{if let Some(s)=auth.session.as_mut(){s.profile=profile.clone();}Ok(profile)},
            Err(e)=>{if e=="Hydra API HTTP 401"{self.invalidate(&mut auth);}Err(e)}
        }
    }
    // Read remote games into an account-scoped, memory-only snapshot. No upload,
    // removal or legacy profile mutation occurs during this migration stage.
    pub async fn refresh_library(&self)->Result<()> {
        let (token,generation)={
            let mut auth=self.auth.lock().await;
            if auth.library_syncing||auth.library_synced {return Ok(());}
            let token=self.ensure_session(&mut auth).await?.access.clone();
            auth.library_syncing=true;
            (token,auth.generation)
        };
        let result=self.fetch_library(&token).await;
        let mut auth=self.auth.lock().await;
        if auth.generation!=generation||auth.session.is_none(){return Err("Hydra account changed during library sync".into());}
        auth.library_syncing=false;
        match result{
            Ok(rows)=>{auth.remote=rows;auth.library_synced=true;Ok(())}
            Err(e)=>Err(e)
        }
    }
    pub async fn library_syncing(&self)->bool{self.auth.lock().await.library_syncing}
    pub async fn needs_library_sync(&self)->bool {
        let auth=self.auth.lock().await;
        auth.session.is_some()&&!auth.library_synced&&!auth.library_syncing
    }
    async fn fetch_library(&self,token:&str)->Result<Vec<Value>>{
        let mut next=Vec::<Value>::new();
        let mut seen=std::collections::HashSet::new();
        for (path,shop,hidden) in [("/profile/games",None,false),("/profile/games",Some("launchbox"),false),("/profile/games/hidden",None,true),("/profile/games/hidden",Some("launchbox"),true)] {
            let mut finished=false;
            for page in 0..50 {
                let mut params=json!({"take":100,"skip":page*100});
                if let Some(shop)=shop{params["shop"]=json!(shop);}
                let data=match self.request(&json!({"method":"get","url":path,"params":params}),Some(token)).await{
                    Ok(v)=>v,
                    Err(e) if e=="Hydra API HTTP 404" && (hidden||shop.is_some())=>{finished=true;break;}
                    Err(e)=>return Err(e),
                };
                let rows=data.as_array().ok_or("Invalid Hydra library response")?;
                for game in rows {
                    if let Some(row)=remote_row(game,hidden) {
                        if seen.insert(row["id"].as_str().unwrap_or("").to_string()){next.push(row);}
                    }
                }
                if rows.len()<100 {finished=true;break;}
            }
            if !finished{return Err("Hydra library pagination limit reached".into());}
        }
        Ok(next)
    }
    pub async fn remote_library(&self,include_hidden:bool)->Vec<Value>{
        let auth=self.auth.lock().await;
        if auth.session.is_none(){return vec![];}
        auth.remote.iter().filter(|v|include_hidden||v["isConcealed"].as_bool()!=Some(true)).cloned().collect()
    }
    pub fn current_owner(&self)->Option<String>{
        match self.auth.try_lock(){
            Ok(auth)=>auth.session.as_ref().and_then(|s|s.profile["id"].as_str().map(str::to_owned)),
            Err(_)=>Some("__krysta_auth_busy".into())
        }
    }
    pub async fn owner_scope(&self)->Option<(u64,String)>{
        let auth=self.auth.lock().await;auth.session.as_ref().and_then(|s|s.profile["id"].as_str().map(|id|(auth.generation,id.to_owned())))
    }
    pub async fn account_token(&self)->Result<String>{
        let mut auth=self.auth.lock().await;
        Ok(self.ensure_session(&mut auth).await?.access.clone())
    }
    pub async fn signout(&self)->Result<()>{
        let mut auth=self.auth.lock().await;
        self.credentials.clear()?;
        auth.generation+=1;
        auth.session=None;auth.remote.clear();auth.restore_attempted=true;auth.library_synced=false;auth.library_syncing=false;
        Ok(())
    }
    fn invalidate(&self,auth:&mut AuthState){
        auth.generation+=1;auth.session=None;auth.remote.clear();auth.restore_attempted=true;auth.library_synced=false;auth.library_syncing=false;
        let _=self.credentials.clear();
    }
    async fn restore(&self,auth:&mut AuthState)->Result<()>{
        if auth.session.is_some()||auth.restore_attempted{return Ok(());}
        let Some(refresh)=self.credentials.load()? else{auth.restore_attempted=true;return Ok(());};
        let result=self.request(&json!({"method":"post","url":"/auth/refresh","data":{"refreshToken":refresh}}),None).await;
        let mut data=match result{
            Ok(v)=>v,
            Err(e) if e=="Hydra API HTTP 401" =>{self.invalidate(auth);return Ok(());}
            Err(e)=>return Err(e)
        };
        if !data.is_object(){return Err("Invalid Hydra refresh response".into());}
        if data["refreshToken"].as_str().is_none(){data["refreshToken"]=json!(refresh);}
        let mut session=session_from_payload(&data)?;
        let profile=self.profile_for(&session.access).await?;
        if profile["id"].as_str().filter(|s|!s.is_empty()).is_none(){return Err("Invalid Hydra profile".into());}
        session.profile=profile;
        let _=self.credentials.save(&session.refresh);
        auth.session=Some(session);auth.restore_attempted=true;
        Ok(())
    }
    async fn ensure_session<'a>(&self,auth:&'a mut AuthState)->Result<&'a mut Session>{
        self.restore(auth).await?;
        if auth.session.is_none(){return Err("user not logged in".into());}
        let current=auth.session.as_ref().unwrap();
        if current.expires<=seconds(){
            let result=self.request(&json!({"method":"post","url":"/auth/refresh","data":{"refreshToken":current.refresh}}),None).await;
            let data=match result{Ok(data)=>data,Err(e)=>{if e=="Hydra API HTTP 401"{self.invalidate(auth);}return Err(e);}};
            let current=auth.session.as_mut().unwrap();
            let access=data["accessToken"].as_str().filter(|s|!s.is_empty()&&s.len()<16384).ok_or("Invalid Hydra refresh")?;
            let expiry=data["expiresIn"].as_u64().filter(|n|*n>0&&*n<=31_536_000).ok_or("Invalid Hydra refresh expiry")?;
            current.access=access.to_owned();
            if let Some(refresh)=data["refreshToken"].as_str().filter(|s|!s.is_empty()&&s.len()<16384){current.refresh=refresh.to_owned();let _=self.credentials.save(&current.refresh);}
            current.expires=seconds().saturating_add(expiry).saturating_sub(expiry.min(60));
        }
        Ok(auth.session.as_mut().unwrap())
    }

    // Keep both requests on one session generation. Never read another
    // account after a concurrent sign-out or expose the bearer token to JS.
    pub async fn achievement_snapshot(&self,shop:&str,id:&str,language:&str)->Result<(Result<Value>,Result<Value>,Option<(u64,String)>)>{
        crate::library::key(shop,id)?;
        let mut path=Url::parse("https://example.invalid/").map_err(|_|"Invalid URL")?;
        path.path_segments_mut().map_err(|_|"Invalid path")?.pop_if_empty().push("games").push(shop).push(id).push("achievements");
        let catalogue=json!({"method":"get","url":path.path(),"params":{"language":language}});
        let mut auth=self.auth.lock().await;
        let session=match self.ensure_session(&mut auth).await{
            Ok(s)=>s,
            Err(e) if e=="user not logged in"=>{
                let defs=self.request(&catalogue,None).await;
                return Ok((defs,Ok(json!([])),None));
            }
            Err(e)=>return Err(e)
        };
        let owner=session.profile["id"].as_str().filter(|s|!s.is_empty()&&s.len()<=512).ok_or("Invalid Hydra account")?;
        let mut url=Url::parse("https://example.invalid/").map_err(|_|"Invalid URL")?;
        url.path_segments_mut().map_err(|_|"Invalid path")?.pop_if_empty().push("users").push(owner).push("games").push("achievements");
        let owner=owner.to_owned();
        let awards=json!({"method":"get","url":url.path(),"params":{"shop":shop,"objectId":id,"language":language}});
        let (defs,remote)=tokio::join!(self.request(&catalogue,Some(&session.access)),self.request(&awards,Some(&session.access)));
        if matches!(&defs,Err(e) if e=="Hydra API HTTP 401")||matches!(&remote,Err(e) if e=="Hydra API HTTP 401"){
            self.invalidate(&mut auth);return Err("Hydra session expired; sign in again".into());
        }
        Ok((defs,remote,Some((auth.generation,owner))))
    }

    pub async fn call(&self,payload:&Value)->Result<Value>{
        let opts=&payload["options"];
        if opts["needsAuth"].as_bool()==Some(false)&&opts["needsSubscription"].as_bool()!=Some(true) {
            // Public mutations are intentionally not enabled; verified account requests use the full method contract.
            if !matches!(payload["method"].as_str(),Some("get"|"getResponse")){return Err("Public Hydra write requests are not enabled".into());}
            return self.request(payload,None).await;
        }
        let mut auth=self.auth.lock().await;
        let session=self.ensure_session(&mut auth).await?;
        if opts["needsSubscription"].as_bool()==Some(true){
            session.profile=self.profile_for(&session.access).await?;
            if !active_subscription(&session.profile){return Err("user does not have hydra cloud subscription".into());}
        }
        let result=self.request(payload,Some(&session.access)).await;
        if matches!(&result,Err(e) if e=="Hydra API HTTP 401"){self.invalidate(&mut auth);}
        result
    }
    // Bind subscription operations to the authenticated generation and owner
    // under the same lock as the HTTP request. Account switches cannot race a
    // snapshot prepare or commit into a different owner's session.
    pub async fn call_owned(&self,payload:&Value,expected:&(u64,String))->Result<Value>{
        let mut auth=self.auth.lock().await;
        if auth.generation!=expected.0{return Err("Hydra account changed".into());}
        let session=self.ensure_session(&mut auth).await?;
        session.profile=self.profile_for(&session.access).await?;
        if session.profile["id"].as_str()!=Some(expected.1.as_str()){return Err("Hydra account changed".into());}
        if !active_subscription(&session.profile){return Err("user does not have hydra cloud subscription".into());}
        let result=self.request(payload,Some(&session.access)).await;
        if matches!(&result,Err(e) if e=="Hydra API HTTP 401"){self.invalidate(&mut auth);}
        result
    }
    async fn request(&self,payload:&Value,token:Option<&str>)->Result<Value>{
        let (url,method)=prepare(&self.base,payload)?;
        let options=&payload["options"];
        let timeout=options["timeout"].as_u64().unwrap_or(20_000).clamp(1000,60_000);
        let verb=match method {"get"|"getResponse"=>Method::GET,"post"|"postResponse"=>Method::POST,"put"=>Method::PUT,"patch"=>Method::PATCH,"delete"=>Method::DELETE,_=>return Err("Invalid Hydra API method".into())};
        let mut request=self.client.request(verb.clone(),url).timeout(Duration::from_millis(timeout));
        if let Some(token)=token{request=request.bearer_auth(token);}
        if verb==Method::POST||verb==Method::PUT||verb==Method::PATCH{request=request.json(&payload["data"]);}
        if let Some(s)=options["ifModifiedSince"].as_str(){
            let timestamp=chrono::DateTime::parse_from_rfc3339(s).map_err(|_|"Invalid Hydra timestamp")?;
            request=request.header("Hydra-If-Modified-Since",timestamp.with_timezone(&chrono::Utc).format("%a, %d %b %Y %H:%M:%S GMT").to_string());
        }
        let mut response=request.send().await.map_err(|e|{
            if e.is_timeout(){"Hydra API timeout".to_string()}else if e.is_connect(){"Hydra API connection failed".to_string()}else{"Hydra API request failed".to_string()}
        })?;
        let status=response.status().as_u16();
        if response.content_length().unwrap_or(0)>MAX_RESPONSE as u64{return Err("Hydra API response too large".into());}
        let mut result=Vec::new();
        while let Some(chunk)=response.chunk().await.map_err(|_|"Hydra API response interrupted".to_string())?{
            if result.len()+chunk.len()>MAX_RESPONSE{return Err("Hydra API response too large".into());}
            result.extend_from_slice(&chunk);
        }
        let accepted=options.get("acceptedStatuses").and_then(Value::as_array).map(|a|a.iter().any(|v|v.as_u64()==Some(status as u64))).unwrap_or((200..300).contains(&status));
        if !accepted || status==401 || (300..400).contains(&status)&&status!=304 {
            return Err(format!("Hydra API HTTP {status}"));
        }
        let data=if result.is_empty(){Value::Null}else{serde_json::from_slice(&result).map_err(|_|"Invalid Hydra API JSON response".to_string())?};
        Ok(if method=="getResponse"||method=="postResponse"{json!({"status":status,"data":data})}else{data})
    }
}
// Same units as the original renderer and account-library sync contract.
fn remote_playtime(game:&Value)->(u64,u64,u64){
    fn seconds_to_ms(value:Option<f64>)->u64{
        value.filter(|v|v.is_finite()&&*v>=0.0).map(|v|(v*1000.0).min(u64::MAX as f64) as u64).unwrap_or(0)
    }
    let platform=&game["runtimeByPlatform"];
    let hydra=platform["hydra"].as_f64();let steam=platform["steam"].as_f64();let epic=platform["epic"].as_f64();
    let combined=game["runtime"].as_f64().or(game["playTimeInSeconds"].as_f64())
      .or(game["playTimeInMilliseconds"].as_f64().map(|v|v/1000.0));
    if hydra.is_some()||steam.is_some()||epic.is_some(){
        let steam=seconds_to_ms(steam);let epic=seconds_to_ms(epic);
        let hydra=if hydra.is_some(){seconds_to_ms(hydra)}else{seconds_to_ms(combined).saturating_sub(steam).saturating_sub(epic)};
        (hydra,steam,epic)
    }else{(seconds_to_ms(combined),0,0)}
}
fn remote_row(game:&Value,hidden:bool)->Option<Value>{
    let source=game.as_object()?;
    let shop=game["shop"].as_str()?;
    let object=game["objectId"].as_str()?;
    if !["steam","epic","custom","launchbox"].contains(&shop)||object.is_empty()||object.len()>512{return None;}
    let mut row=source.clone();
    row.insert("id".into(),json!(format!("{shop}:{object}")));
    row.insert("remoteId".into(),game["id"].clone());
    row.insert("isConcealed".into(),json!(hidden||game["isConcealed"].as_bool()==Some(true)));
    row.insert("isDeleted".into(),json!(false));
    row.insert("favorite".into(),json!(game["isFavorite"].as_bool().unwrap_or(false)));
    row.insert("addedToLibraryAt".into(),game["createdAt"].clone());
    let (hydra_ms,steam_ms,epic_ms)=remote_playtime(game);
    row.insert("playTimeInMilliseconds".into(),json!(hydra_ms));
    row.insert("steamPlayTimeInMilliseconds".into(),json!(steam_ms));
    row.insert("epicPlayTimeInMilliseconds".into(),json!(epic_ms));
    row.insert("download".into(),Value::Null);
    row.insert("executablePath".into(),Value::Null);
    // Remote data never authorizes a local executable path.
    if game["title"].as_str().is_none(){row.insert("title".into(),json!(object));}
    Some(Value::Object(row))
}
fn prepare<'a>(base:&Url,payload:&'a Value)->Result<(Url,&'a str)> {
    let method=payload["method"].as_str().ok_or("Missing Hydra API method")?;
    if !["get","getResponse","post","postResponse","put","patch","delete"].contains(&method){return Err("Invalid Hydra API method".into());}
    let path=payload["url"].as_str().ok_or("Missing Hydra API path")?;
    if !path.starts_with('/') || path.starts_with("//") || path.len()>2048 || path.contains('\\') || path.contains('#') || path.chars().any(char::is_control) {return Err("Invalid Hydra API path".into());}
    let mut url=Url::parse(&format!("{}{}",base.as_str().trim_end_matches('/'),path)).map_err(|_|"Invalid Hydra API URL")?;
    if url.origin()!=base.origin() {return Err("Invalid Hydra API origin".into());}
    if !payload["params"].is_null(){
        let params=payload["params"].as_object().ok_or("Invalid Hydra API params")?;
        if params.len()>100{return Err("Too many Hydra API parameters".into());}
        let mut pairs=Vec::new();
        for (k,v) in params{append_param(&mut pairs,k,v,0)?;}
        url.query_pairs_mut().extend_pairs(pairs);
    }
    if url.as_str().len()>8192{return Err("Hydra API URL too long".into());}
    Ok((url,method))
}
fn append_param(out:&mut Vec<(String,String)>,key:&str,v:&Value,depth:usize)->Result<()> {
    if depth>4 || out.len()>=200 || key.len()>256 {return Err("Hydra API parameters too complex".into());}
    match v{
        Value::Null=>{},
        Value::String(s)=>{out.push((key.to_owned(),s.clone()));},
        Value::Bool(_) | Value::Number(_)=>{out.push((key.to_owned(),v.to_string()));},
        Value::Array(values)=>for x in values {append_param(out,&format!("{key}[]"),x,depth+1)?;},
        Value::Object(values)=>for(k,x)in values{append_param(out,&format!("{key}[{k}]"),x,depth+1)?;},
    }
    Ok(())
}
#[cfg(test)]
mod tests{
    use super::*;
    #[tokio::test]
    #[ignore="requires the configured live public Hydra API; no account or credential"]
    async fn live_public_hydra_assets(){
        let h=Hydra::new().unwrap();
        let data=h.call(&json!({"method":"get","url":"/games/steam/620/assets","options":{"needsAuth":false}})).await.expect("Public Hydra assets endpoint unavailable");
        assert!(data.is_object(),"Hydra returned no public game assets");
        assert_eq!(data["shop"],"steam");assert_eq!(data["objectId"],"620");
    }
    #[test] fn remote_runtime_parts_match_legacy_units(){
        let row=remote_row(&json!({"shop":"steam","objectId":"12","runtime":100,"runtimeByPlatform":{"steam":30,"epic":10}}),false).unwrap();
        assert_eq!(row["playTimeInMilliseconds"],60000);
        assert_eq!(row["steamPlayTimeInMilliseconds"],30000);
        assert_eq!(row["epicPlayTimeInMilliseconds"],10000);
        assert_eq!(remote_playtime(&json!({"playTimeInMilliseconds":3500})),(3500,0,0));
    }
    #[test] fn remote_library_rows_cannot_supply_local_executables(){
        let row=remote_row(&json!({"shop":"steam","objectId":"123","id":"server-id","title":"Game","executablePath":"bad","isFavorite":true}),true).unwrap();
        assert_eq!(row["id"],"steam:123");assert_eq!(row["remoteId"],"server-id");
        assert_eq!(row["executablePath"],Value::Null);assert_eq!(row["isConcealed"],true);
    }
    #[test] fn callback_is_bounded_and_validated(){
        let payload=STANDARD.encode(json!({"accessToken":"test-access","refreshToken":"test-refresh","expiresIn":3600}).to_string());
        let mut url=Url::parse("hydralauncher://auth").unwrap();
        url.query_pairs_mut().append_pair("payload",&payload);
        let s=session_from_payload(&callback_payload(&url).unwrap()).unwrap();
        assert_eq!(s.access,"test-access");
        assert!(callback_payload(&Url::parse("https://example.com/auth").unwrap()).is_err());
    }
    #[tokio::test] async fn protected_calls_cannot_be_made_without_login(){
        let h=Hydra::new().unwrap();
        assert_eq!(h.call(&json!({"method":"get","url":"/profile/me"})).await.unwrap_err(),"user not logged in");
        assert!(h.call(&json!({"method":"post","url":"/profile/me","options":{"needsAuth":false}})).await.is_err());
    }
    #[tokio::test] async fn mock_login_restore_and_logout(){
        use wiremock::{MockServer,Mock,ResponseTemplate,matchers::{method,path,header,body_json}};
        let server=MockServer::start().await;
        let mut h=Hydra::new().unwrap();
        h.base=Url::parse(&server.uri()).unwrap();
        Mock::given(method("GET")).and(path("/profile/me")).and(header("authorization","Bearer test-access"))
          .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"fixture-account","displayName":"Fixture"}))).mount(&server).await;
        Mock::given(method("POST")).and(path("/auth/refresh")).and(body_json(json!({"refreshToken":"test-refresh"})))
          .respond_with(ResponseTemplate::new(200).set_body_json(json!({"accessToken":"test-access","refreshToken":"rotated-refresh","expiresIn":3600}))).expect(1).mount(&server).await;
        let mut url=Url::parse("hydralauncher://auth").unwrap();
        url.query_pairs_mut().append_pair("payload",&STANDARD.encode(json!({"accessToken":"test-access","refreshToken":"test-refresh","expiresIn":3600}).to_string()));
        let generation=h.begin_signin().await;
        assert!(h.finish_signin(&url,generation).await.unwrap());
        assert_eq!(h.me().await.unwrap()["id"],"fixture-account");
        assert_eq!(h.credentials.load().unwrap().as_deref(),Some("test-refresh"));
        {let mut auth=h.auth.lock().await;auth.session=None;auth.restore_attempted=false;}
        assert_eq!(h.me().await.unwrap()["id"],"fixture-account");
        assert_eq!(h.credentials.load().unwrap().as_deref(),Some("rotated-refresh"));
        h.signout().await.unwrap();
        assert!(h.credentials.load().unwrap().is_none());
        assert!(h.me().await.unwrap().is_null());
        server.verify().await;
    }
    #[tokio::test] async fn authenticated_achievement_snapshot_uses_only_current_owner(){
        use wiremock::{MockServer,Mock,ResponseTemplate,matchers::{method,path,header,query_param}};
        let server=MockServer::start().await;let mut h=Hydra::new().unwrap();h.base=Url::parse(&server.uri()).unwrap();
        Mock::given(method("GET")).and(path("/profile/me")).and(header("authorization","Bearer test-access")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"fixture-owner"}))).mount(&server).await;
        Mock::given(method("GET")).and(path("/games/steam/620/achievements")).and(query_param("language","pl")).and(header("authorization","Bearer test-access")).respond_with(ResponseTemplate::new(200).set_body_json(json!([{"name":"a","displayName":"A"}]))).expect(1).mount(&server).await;
        Mock::given(method("GET")).and(path("/users/fixture-owner/games/achievements")).and(query_param("objectId","620")).and(query_param("shop","steam")).and(header("authorization","Bearer test-access")).respond_with(ResponseTemplate::new(200).set_body_json(json!([{"name":"a","unlockTime":123}]))).expect(1).mount(&server).await;
        let mut url=Url::parse("hydralauncher://auth").unwrap();
        url.query_pairs_mut().append_pair("payload",&STANDARD.encode(json!({"accessToken":"test-access","refreshToken":"test-refresh","expiresIn":3600}).to_string()));
        let generation=h.begin_signin().await;h.finish_signin(&url,generation).await.unwrap();
        let (defs,awards,scope)=h.achievement_snapshot("steam","620","pl").await.unwrap();
        assert_eq!(scope,h.owner_scope().await);
        assert_eq!(defs.unwrap()[0]["name"],"a");assert_eq!(awards.unwrap()[0]["unlockTime"],123);
        server.verify().await;
    }
    #[test] fn respects_origin_auth_and_params(){
        let base=Url::parse(FALLBACK_API).unwrap();
        let p=json!({"method":"getResponse","url":"/games","params":{"query":"a&b","tags":[1,2]},"options":{"needsAuth":false}});
        let (url,method)=prepare(&base,&p).unwrap();
        assert_eq!(method,"getResponse");
        assert_eq!(url.origin(),base.origin());
        assert!(url.as_str().contains("query=a%26b"));
        assert!(url.as_str().contains("tags%5B%5D=1"));
        for bad in ["https://example.com/","//example.com/","/\\example.com/"]{
            let mut p=p.clone();p["url"]=json!(bad);assert!(prepare(&base,&p).is_err());
        }
        let mut p=p.clone();p["method"]=json!("put");assert_eq!(prepare(&base,&p).unwrap().1,"put");
        p["method"]=json!("invalid");assert!(prepare(&base,&p).is_err());
    }
}

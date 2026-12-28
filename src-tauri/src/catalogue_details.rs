// Historic catalogue/detail IPC contract backed by actual Steam and public
// Hydra endpoints. Persistent SQLite cache is isolated from Electron.
use crate::{Backend,library,steam,store::Store};
use serde_json::{json,Value};
use std::time::{Duration,SystemTime,UNIX_EPOCH};
use tauri::Manager;
type Result<T>=std::result::Result<T,String>;
const DAY:u64=86_400_000;
const PAGE_TTL:u64=300_000;
const ASSET_TTL:u64=8*3600*1000;
fn now()->u64{SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64}
fn err(e:impl std::fmt::Display)->String{e.to_string()}
fn arg(args:&[Value],i:usize)->Result<&str>{args.get(i).and_then(Value::as_str).ok_or("Missing catalogue argument".into())}
fn recent(data:&Value,field:&str,ttl:u64)->bool{
    let current=now();
    data.is_object()&&data[field].as_u64().is_some_and(|stamp|stamp<=current&&current-stamp<ttl)
}
fn endpoint(shop:&str,id:&str,suffix:&str)->Result<String>{
    library::key(shop,id)?;
    let mut url=reqwest::Url::parse("https://example.invalid/").map_err(err)?;
    url.path_segments_mut().map_err(|_|"Invalid path")?.pop_if_empty().push("games").push(shop).push(id).push(suffix);
    Ok(url.path().to_owned())
}
pub fn compose_artwork(mut assets:Value,selection:&Value)->Value{
    if !assets.is_object(){return assets;}
    let selected=&selection["selected"];
    let mut kinds=Vec::new();
    for (kind,field) in [("icon","iconUrl"),("logo","logoImageUrl"),("hero","libraryHeroImageUrl"),("grid","coverImageUrl")]{
        if let Some(url)=selected[kind]["url"].as_str(){
            // Imported selections are URLs, not instructions or executable paths.
            if let Ok(parsed)=reqwest::Url::parse(url){
                if parsed.scheme()=="https"&&parsed.username().is_empty()&&parsed.password().is_none(){
                    assets[field]=json!(url);kinds.push(kind);
                }
            }
        }
    }
    if !kinds.is_empty(){assets["selectedArtworkTypes"]=json!(kinds);}
    assets
}
fn with_artwork(store:&Store,shop:&str,id:&str,options:Option<&Value>,assets:Value)->Result<Value>{
    let identity=options.and_then(|v|v.get("artworkIdentity"));
    let selection_shop=identity.and_then(|v|v["shop"].as_str()).unwrap_or(shop);
    let selection_id=identity.and_then(|v|v["objectId"].as_str()).unwrap_or(id);
    let selection=store.get("artworkSelection",&library::key(selection_shop,selection_id)?)?;
    Ok(compose_artwork(assets,&selection))
}
fn fill_missing(mut preferred:Value,fallback:&Value)->Value{
    if !preferred.is_object(){return fallback.clone();}
    let Some(fields)=fallback.as_object() else{return preferred;};
    for (key,value) in fields{
        if preferred[key].is_null(){preferred[key]=value.clone();}
    }
    preferred
}
fn steam_asset_cache(store:&Store,key:&str,mut fallback:Value)->Result<Value>{
    let existing=store.get("gameShopAssets",key)?;
    if fallback.is_object(){fallback["catalogueAssetOrigin"]=json!("steam");}
    if existing.is_object()&&existing["catalogueAssetOrigin"]!="steam"{
        let merged=fill_missing(existing,&fallback);
        store.put("gameShopAssets",key,&merged)?;
        return Ok(merged);
    }
    let merged=fill_missing(fallback,&existing);
    if merged.is_object(){store.put("gameShopAssets",key,&merged)?;}
    Ok(merged)
}
pub async fn game_details(state:&Backend,args:&[Value])->Result<Value>{
    let id=arg(args,0)?;let shop=arg(args,1)?;
    if shop=="custom"{return Ok(Value::Null);}
    if shop!="steam"{return Err("KRYSTA_NOT_MIGRATED: non-Steam store details".into());}
    let game_key=library::key(shop,id)?;
    let lang=arg(args,2)?;let lang=steam::steam_language(lang);
    let key=format!("{game_key}:{lang}");
    let cached={let db=state.store.lock().map_err(err)?;db.get("gameShopCache",&key)?};
    let mut detail=if recent(&cached,"updatedAt",DAY){cached.clone()}
      else{match state.steam.details(id,lang).await{
          Ok(data) if data.is_object()=>{
              let mut data=data;
              let fallback=data.as_object_mut().and_then(|row|row.remove("assets")).unwrap_or(Value::Null);
              let db=state.store.lock().map_err(err)?;
              steam_asset_cache(&db,&game_key,fallback)?;
              db.put("gameShopCache",&key,&data)?;
              data
          },
          Ok(data) if cached.is_object()=>{let _=data;cached.clone()},
          Ok(data)=>data,
          Err(_) if cached.is_object()=>cached.clone(),
          Err(e)=>return Err(e)
      }};
    if !detail.is_object(){return Ok(detail);}
    let db=state.store.lock().map_err(err)?;
    let assets=db.get("gameShopAssets",&game_key)?;
    if let Some(title)=assets["title"].as_str().filter(|s|!s.trim().is_empty()){detail["name"]=json!(title);}
    detail["assets"]=with_artwork(&db,shop,id,args.get(3),assets)?;
    Ok(detail)
}
pub async fn game_assets(state:&Backend,args:&[Value])->Result<Value>{
    let id=arg(args,0)?;let shop=arg(args,1)?;
    let key=library::key(shop,id)?;
    if shop=="custom"{return Ok(Value::Null);}
    let options=args.get(2).unwrap_or(&Value::Null);
    let cached={let db=state.store.lock().map_err(err)?;db.get("gameShopAssets",&key)?};
    if options["cacheOnly"].as_bool()==Some(true)||
       (options["forceFresh"].as_bool()!=Some(true)&&cached["catalogueAssetOrigin"]!="steam"&&recent(&cached,"updatedAt",ASSET_TTL)){
        let db=state.store.lock().map_err(err)?;
        return with_artwork(&db,shop,id,Some(options),cached);
    }
    let request=state.hydra.call(&json!({"method":"get","url":endpoint(shop,id,"assets")?,"options":{"needsAuth":false}})).await;
    let mut failure=None;
    if let Ok(ref value)=request{
        if value.is_object()&&value["objectId"].as_str()==Some(id)&&value["shop"].as_str()==Some(shop){
            let mut fresh=value.clone();
            fresh["updatedAt"]=json!(now());fresh["catalogueAssetOrigin"]=json!("hydra");
            let db=state.store.lock().map_err(err)?;
            let previous=db.get("gameShopAssets",&key)?;
            let mut merged=fill_missing(fresh,&previous);
            if options["forceFresh"].as_bool()!=Some(true){
                if let Some(t)=previous["title"].as_str().filter(|t|!t.trim().is_empty()){merged["title"]=json!(t);}
            }
            db.put("gameShopAssets",&key,&merged)?;
            return with_artwork(&db,shop,id,Some(options),merged);
        }
        if !value.is_null(){failure=Some("Invalid catalogue assets response".to_owned());}
    }else if let Err(e)=request{failure=Some(e);}
    if cached.is_object(){
        let db=state.store.lock().map_err(err)?;
        return with_artwork(&db,shop,id,Some(options),db.get("gameShopAssets",&key)?);
    }
    if shop=="steam"{
        // A public Steam store result is real fallback artwork when Hydra is
        // down. No invented account metadata or source availability.
        let details=state.steam.details(id,"english").await;
        if let Ok(data)=details{
            if data["assets"].is_object(){
                let db=state.store.lock().map_err(err)?;
                let merged=steam_asset_cache(&db,&key,data["assets"].clone())?;
                return with_artwork(&db,shop,id,Some(options),merged);
            }
        }
    }
    if let Some(e)=failure{return Err(e);}
    Ok(Value::Null)
}
pub async fn game_stats(state:&Backend,args:&[Value])->Result<Value>{
    let id=arg(args,0)?;let shop=arg(args,1)?;let key=library::key(shop,id)?;
    if shop=="custom"{return Ok(Value::Null);}
    let cached={let db=state.store.lock().map_err(err)?;db.get("gameStatsAssets",&key)?};
    if recent(&cached,"updatedAt",30*60*1000){return Ok(cached);}
    match state.hydra.call(&json!({"method":"get","url":endpoint(shop,id,"stats")?,"options":{"needsAuth":false}})).await{
        Ok(mut value) if value.is_object()=>{value["updatedAt"]=json!(now());let db=state.store.lock().map_err(err)?;db.put("gameStatsAssets",&key,&value)?;Ok(value)},
        _ if cached.is_object()=>Ok(cached),
        Ok(Value::Null)=>Ok(Value::Null),
        Ok(_)=>Err("Invalid game stats response".into()),
        Err(e)=>Err(e)
    }
}
pub async fn catalogue_names(state:&Backend,args:&[Value])->Result<Value>{
    let list=arg(args,0)?;
    if !["developers","publishers"].contains(&list){return Err("Invalid catalogue name list".into());}
    let key=format!("steam:{list}");
    let cached={let db=state.store.lock().map_err(err)?;db.get("catalogueNamesCache",&key)?};
    if recent(&cached,"updatedAt",DAY)&&cached["names"].is_array(){return Ok(cached["names"].clone());}
    match state.hydra.call(&json!({"method":"get","url":format!("/catalogue/steam/{list}"),"options":{"needsAuth":false}})).await{
        Ok(value) if value.as_array().is_some_and(|rows|rows.iter().all(Value::is_string))=>{
            let db=state.store.lock().map_err(err)?;
            db.put("catalogueNamesCache",&key,&json!({"names":value,"updatedAt":now()}))?;Ok(value)
        }
        _ if cached["names"].is_array()=>Ok(cached["names"].clone()),
        Ok(_)=>Err("Invalid catalogue names response".into()),
        Err(e)=>Err(e)
    }
}
// Disk snapshots survive application restart and serve real previous data when
// the Steam connection fails. Bound the number of pages, not game count.
fn page_key(args:&[Value])->Result<String>{
    steam::page_cache_key(args)
}
pub async fn page(state:&Backend,args:&[Value])->Result<Value>{
    let key=page_key(args)?;
    let force=args.get(5).and_then(Value::as_bool).unwrap_or(false);
    let cached={let db=state.store.lock().map_err(err)?;db.get("steamCataloguePages",&key)?};
    if recent(&cached,"checkedAt",PAGE_TTL)&&!force{return Ok(cached);}
    match state.steam.page(args).await{
        Ok(value)=>{
            let db=state.store.lock().map_err(err)?;
            db.put("steamCataloguePages",&key,&value)?;
            let entries=db.list("steamCataloguePages",true)?;
            if let Some(entries)=entries.as_array(){
                if entries.len()>256{
                    if let Some(old)=entries.iter().min_by_key(|row|row[1]["checkedAt"].as_u64().unwrap_or(0)).and_then(|row|row[0].as_str()){
                        db.del("steamCataloguePages",old)?;
                    }
                }
            }
            Ok(value)
        }
        Err(_) if cached.is_object()=>Ok(cached),
        Err(e)=>Err(e)
    }
}
pub fn start_daily_refresh(app:tauri::AppHandle){
    // No outgoing live request during deterministic startup smoke checks.
    if std::env::var_os("KRYSTA_SMOKE_REPORT_PATH").is_some(){return;}
    tauri::async_runtime::spawn(async move{
        tokio::time::sleep(Duration::from_secs(8)).await;
        loop{
            let state=app.state::<Backend>();
            let lang={
                state.store.lock().ok().and_then(|db|db.get("","userPreferences").ok())
                    .and_then(|p|p["language"].as_str().map(|s|if steam::steam_language(s)=="polish"{"polish"}else{"english"}))
                    .unwrap_or("polish")
            };
            let args=vec![json!("new"),json!(""),json!(0),Value::Null,json!(lang),json!(false)];
            let due=page_key(&args).ok().and_then(|key|state.store.lock().ok().and_then(|db|db.get("steamCataloguePages",&key).ok())).is_none_or(|value|!recent(&value,"checkedAt",DAY));
            if due{let _=page(&state,&args).await;}
            drop(state);
            tokio::time::sleep(Duration::from_secs(30*60)).await;
        }
    });
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn safe_game_path_and_artwork_selection(){
        let path=endpoint("epic","id/with?stuff","assets").unwrap();
        assert_eq!(path,"/games/epic/id%2Fwith%3Fstuff/assets");
        let assets=compose_artwork(json!({"coverImageUrl":"old","logoImageUrl":"old-logo"}),&json!({"selected":{"grid":{"url":"https://cdn.example.com/grid.png"},"logo":{"url":"javascript:bad()"}}}));
        assert_eq!(assets["coverImageUrl"],"https://cdn.example.com/grid.png");assert_eq!(assets["logoImageUrl"],"old-logo");
    }
    #[test]fn persistent_snapshot_and_cache_age(){
        let dir=tempfile::tempdir().unwrap();let file=dir.path().join("catalogue.sqlite");
        let args=vec![json!("new"),json!(""),json!(0),Value::Null,json!("polish"),json!(false)];
        let key=page_key(&args).unwrap();
        let data=json!({"checkedAt":now(),"games":[{"id":"123","title":"Fixture"}],"total":1});
        {let db=Store::open(&file).unwrap();db.put("steamCataloguePages",&key,&data).unwrap();}
        let db=Store::open(&file).unwrap();let restored=db.get("steamCataloguePages",&key).unwrap();
        assert_eq!(restored,data);assert!(recent(&restored,"checkedAt",DAY));
        assert!(!recent(&json!({"checkedAt":0}),"checkedAt",DAY));
    }
}

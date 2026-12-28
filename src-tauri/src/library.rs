// Local Windows library commands. Remote account mutations, managed stores,
// cloud restores and emulator launches must use their own verified services.
use crate::store::Store;
use serde_json::{json,Value};
use std::path::{Path,PathBuf};
pub type Result<T>=std::result::Result<T,String>;

pub fn key(shop:&str,id:&str)->Result<String>{
    if !["steam","custom","epic","launchbox"].contains(&shop)||id.is_empty()||id.len()>512||
        id.chars().any(|c|c.is_control()||c==':'){
        return Err("Invalid game identifier".into());
    }
    Ok(format!("{shop}:{id}"))
}
pub fn timestamp()->String{
    chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(chrono::SecondsFormat::Millis,true)
}
pub fn millis(value:&Value)->u64{
    value.as_f64().filter(|v|v.is_finite()&&*v>=0.0).map(|v|v.min(u64::MAX as f64) as u64).unwrap_or(0)
}
pub fn displayed_playtime(game:&Value)->u64{
    ["playTimeInMilliseconds","steamPlayTimeInMilliseconds","epicPlayTimeInMilliseconds"]
        .iter().fold(0u64,|sum,field|sum.saturating_add(millis(&game[*field])))
}
pub fn game(store:&Store,key:&str)->Result<Value>{
    let game=store.get("games",key)?;
    if !game.is_object()||game["isDeleted"].as_bool()==Some(true){return Err("Nie znaleziono gry w lokalnej bibliotece".into());}
    Ok(game)
}
fn local_editable(game:&Value)->Result<()>{
    if !matches!(game["shop"].as_str(),Some("custom"|"steam"))||!game["remoteId"].is_null()||
       game["objectId"].as_str().is_some_and(|id|id.starts_with("ubisoft-")) ||
       game["source"].as_str().is_some_and(|source|matches!(source,"steam"|"epic"))||
       game["hasActiveSteamImport"].as_bool()==Some(true)||game["hasActiveEpicImport"].as_bool()==Some(true){
        return Err("Ta gra wymaga jeszcze przeniesienia integracji konta/sklepu".into());
    }
    Ok(())
}
pub fn check_launchable(game:&Value)->Result<()>{
    local_editable(game)?;
    if game["automaticCloudSync"].as_bool()==Some(true){
        return Err("Ta gra ma automatyczną synchronizację zapisów. Uruchom ją w wersji 1.0.76, dopóki obsługa chmury nie zostanie przeniesiona.".into());
    }
    if game["trackingExecutablePaths"].as_array().is_some_and(|v|!v.is_empty()){
        return Err("Ta gra wymaga śledzenia dodatkowych procesów; ta funkcja nie jest jeszcze przeniesiona".into());
    }
    Ok(())
}
pub fn executable(path:&str)->Result<PathBuf>{
    let p=Path::new(path);
    if path.len()>32768||!p.is_absolute()||p.extension().and_then(|e|e.to_str()).is_none_or(|e|!e.eq_ignore_ascii_case("exe")){
        return Err("Wybierz istniejący plik wykonywalny .exe zainstalowanej gry".into());
    }
    if !p.is_file(){return Err("Nie znaleziono pliku wykonywalnego gry".into());}
    std::fs::canonicalize(p).map_err(|_|"Nie można odczytać pliku wykonywalnego".into())
}
pub fn same_path(a:&str,b:&str)->bool{
    let canonical=|s:&str|std::fs::canonicalize(s).ok();
    match (canonical(a),canonical(b)){
        (Some(a),Some(b))=>{
            #[cfg(windows)] {a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())}
            #[cfg(not(windows))] {a==b}
        }
        _=>{
            #[cfg(windows)] {a.replace('/',"\\").eq_ignore_ascii_case(&b.replace('/',"\\"))}
            #[cfg(not(windows))] {a==b}
        }
    }
}
pub fn find_by_path(store:&Store,path:&str,except:Option<&str>)->Result<Value>{
    let rows=store.list("games",true)?;
    for item in rows.as_array().ok_or("Invalid library data")?{
        if item[0].as_str()==except||item[1]["isDeleted"].as_bool()==Some(true){continue;}
        if item[1]["executablePath"].as_str().is_some_and(|p|same_path(p,path)){
            return Ok(item[1].clone());
        }
    }
    Ok(Value::Null)
}
fn title(value:&Value)->Result<&str>{
    value.as_str().map(str::trim).filter(|s|!s.is_empty()&&s.len()<=1024&&!s.chars().any(char::is_control))
      .ok_or("Nieprawidłowa nazwa gry".into())
}
fn optional_text(value:Option<&Value>,max:usize)->Result<Value>{
    match value{
        None|Some(Value::Null)=>Ok(Value::Null),
        Some(Value::String(s)) if s.len()<=max&&!s.contains('\0')=>{
            if s.trim().is_empty(){Ok(Value::Null)}else{Ok(json!(s))}
        }
        _=>Err("Invalid text value".into())
    }
}
fn text_arg(args:&[Value],index:usize)->Result<&str>{args.get(index).and_then(Value::as_str).ok_or("Missing string argument".into())}
fn base_game(shop:&str,id:&str,title:&str)->Value{
    json!({"shop":shop,"objectId":id,"title":title,"remoteId":null,"source":"hydra",
      "isDeleted":false,"isConcealed":false,"isHiddenFromOthers":false,"isPinned":false,"pinnedDate":null,
      "playTimeInMilliseconds":0,"lastTimePlayed":null,"addedToLibraryAt":timestamp(),
      "executablePath":null,"executablePathUpdatedAt":null,"launchOptions":null,"favorite":false,
      "automaticCloudSync":false,"hasManuallyUpdatedPlaytime":false,"platform":null})
}
pub fn add_custom(store:&Store,args:&[Value],selected:bool)->Result<Value>{
    let name=title(args.first().unwrap_or(&Value::Null))?;
    let path=text_arg(args,1)?;
    if !selected{return Err("Wybierz plik EXE za pomocą natywnego okna wyboru pliku".into());}
    executable(path)?;
    if !find_by_path(store,path,None)?.is_null(){return Err("Gra korzystająca z tego pliku jest już w bibliotece".into());}
    let id=uuid::Uuid::new_v4().to_string();let key=key("custom",&id)?;
    let icon=optional_text(args.get(2),8192)?;let logo=optional_text(args.get(3),8192)?;let hero=optional_text(args.get(4),8192)?;
    // Artwork is only referenced here; arbitrary local files aren't copied or deleted.
    let mut game=base_game("custom",&id,name);
    game["executablePath"]=json!(path);game["executablePathUpdatedAt"]=json!(timestamp());
    game["iconUrl"]=icon.clone();game["logoImageUrl"]=logo.clone();game["libraryHeroImageUrl"]=hero.clone();
    let assets=json!({"shop":"custom","objectId":id,"title":name,"updatedAt":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
        "iconUrl":icon,"libraryImageUrl":icon.as_str().unwrap_or(""),"coverImageUrl":icon.as_str().unwrap_or(""),
        "logoImageUrl":logo.as_str().unwrap_or(""),"libraryHeroImageUrl":hero.as_str().unwrap_or(""),"logoPosition":null,"downloadSources":[]});
    store.put_game_and_assets(&key,&game,&assets)?;
    Ok(game)
}
pub fn add_catalogue(store:&Store,args:&[Value],remote_exists:bool)->Result<Value>{
    let shop=text_arg(args,0)?;let id=text_arg(args,1)?;
    if shop!="steam"||!id.bytes().all(|b|b.is_ascii_digit())||id.len()>20{return Err("Migracja zapisu biblioteki obsługuje obecnie lokalne gry Steam i własne".into());}
    let key=key(shop,id)?;let name=title(args.get(2).unwrap_or(&Value::Null))?;
    let previous=store.get("games",&key)?;
    if remote_exists&&(!previous.is_object()||previous["isDeleted"].as_bool()==Some(true)){
        return Err("Gra istnieje już na koncie Hydra. Zapis zmian konta nie jest jeszcze przeniesiony".into());
    }
    let platform=optional_text(args.get(3),128)?;
    let mut row=if previous.is_object(){local_editable(&previous)?;previous}else{base_game(shop,id,name)};
    row["isDeleted"]=json!(false);
    if row["addedToLibraryAt"].is_null(){row["addedToLibraryAt"]=json!(timestamp());}
    if row["platform"].is_null()&&!platform.is_null(){row["platform"]=platform;}
    store.put("games",&key,&row)?;
    Ok(Value::Null)
}
pub fn edit(store:&Store,channel:&str,args:&[Value],selected:bool,remote_exists:bool,running:bool)->Result<Value>{
    let shop=text_arg(args,0)?;let id=text_arg(args,1)?;let key=key(shop,id)?;
    let mut row=game(store,&key)?;
    local_editable(&row)?;
    if remote_exists&&matches!(channel,"addGameToFavorites"|"removeGameFromFavorites"|"toggleGamePin"|"setGameVisibility"|"changeGamePlayTime"|"resetGamePlayTime"|"removeGameFromLibrary"){
        return Err("Zmiany na koncie Hydra nie są jeszcze przeniesione. Ta operacja działa na grach lokalnych.".into());
    }
    if running&&matches!(channel,"updateExecutablePath"|"updateLaunchOptions"|"changeGamePlayTime"|"resetGamePlayTime"|"removeGameFromLibrary"){
        return Err("Zamknij grę przed zmianą jej ustawień".into());
    }
    let mut response=Value::Null;
    match channel{
        "addGameToFavorites"|"removeGameFromFavorites"=>row["favorite"]=json!(channel=="addGameToFavorites"),
        "toggleGamePin"=>{
            let pin=args.get(2).and_then(Value::as_bool).ok_or("Invalid pin value")?;
            row["isPinned"]=json!(pin);row["pinnedDate"]=if pin{json!(timestamp())}else{Value::Null};
        }
        "setGameVisibility"=>{
            let field=text_arg(args,2)?;let value=args.get(3).and_then(Value::as_bool).ok_or("Invalid visibility")?;
            if field!="isConcealed"{return Err("Prywatność konta Hydra nie jest jeszcze przeniesiona".into());}
            row["isConcealed"]=json!(value);
            response=json!({"isConcealed":value,"isHiddenFromOthers":row["isHiddenFromOthers"].as_bool().unwrap_or(false)});
        }
        "updateExecutablePath"=>{
            let new=optional_text(args.get(2),32768)?;
            if row["automaticCloudSync"].as_bool()==Some(true)&&new!=row["executablePath"]{
                return Err("Zmiana ścieżki gry synchronizowanej z chmurą nie jest jeszcze dostępna".into());
            }
            if let Some(path)=new.as_str(){
                executable(path)?;
                let already=row["executablePath"].as_str().is_some_and(|old|same_path(old,path));
                if !already&&!selected{return Err("Wybierz plik EXE w natywnym oknie wyboru".into());}
                if !find_by_path(store,path,Some(&key))?.is_null(){return Err("Inna gra używa tego pliku".into());}
            }
            if new!=row["executablePath"]{
                row["executablePathUpdatedAt"]=if new.is_null(){Value::Null}else{json!(timestamp())};
                row["installedSizeInBytes"]=Value::Null;
            }
            row["executablePath"]=new;
        }
        "updateLaunchOptions"=>{
            let options=optional_text(args.get(2),4096)?;
            crate::processes::parse_options(options.as_str().unwrap_or(""))?;
            row["launchOptions"]=options;
        }
        "changeGamePlayTime"=>{
            let time=args.get(2).and_then(Value::as_f64).filter(|n|n.is_finite()&&*n>=0.0&&*n<=315_576_000_000.0).ok_or("Invalid playtime")?;
            row["playTimeInMilliseconds"]=json!((time*1000.0).round() as u64);
            row["hasManuallyUpdatedPlaytime"]=json!(true);
            row["unsyncedDeltaPlayTimeInMilliseconds"]=json!(0);
        }
        "resetGamePlayTime"=>{
            row["playTimeInMilliseconds"]=json!(0);row["lastTimePlayed"]=Value::Null;
            row["hasManuallyUpdatedPlaytime"]=json!(false);row["unsyncedDeltaPlayTimeInMilliseconds"]=json!(0);
        }
        "removeGameFromLibrary"=>{
            if row["automaticCloudSync"].as_bool()==Some(true){return Err("Ta gra korzysta z chmury. Usuń ją w starej wersji Krysty.".into());}
            // Soft delete only. Never delete existing game files, saves or legacy artwork.
            row["isDeleted"]=json!(true);row["executablePath"]=Value::Null;row["executablePathUpdatedAt"]=Value::Null;
            row["installedSizeInBytes"]=Value::Null;
        }
        _=>return Err("Unsupported local library command".into())
    }
    store.put("games",&key,&row)?;
    Ok(response)
}
pub fn rename_custom(store:&Store,params:&Value,remote_exists:bool)->Result<Value>{
    let shop=params["shop"].as_str().ok_or("Missing shop")?;
    let id=params["objectId"].as_str().ok_or("Missing game id")?;
    if shop!="custom"||remote_exists{return Err("Edycja tej gry nie jest jeszcze przeniesiona".into());}
    let key=key(shop,id)?;let mut row=game(store,&key)?;local_editable(&row)?;
    let title=title(&params["title"])?;
    row["title"]=json!(title);
    let mut assets=store.get("gameShopAssets",&key)?;
    if !assets.is_object(){assets=json!({"shop":shop,"objectId":id,"downloadSources":[]});}
    assets["title"]=json!(title);
    for field in ["iconUrl","logoImageUrl","libraryHeroImageUrl","customCoverImageUrl"]{
        if let Some(value)=params.get(field){
            let next=optional_text(Some(value),8192)?;
            row[field]=next.clone();
            assets[field]=next;
        }
    }
    assets["libraryImageUrl"]=json!(row["iconUrl"].as_str().unwrap_or(""));
    assets["coverImageUrl"]=json!(row["customCoverImageUrl"].as_str().or(row["iconUrl"].as_str()).unwrap_or(""));
    store.put_game_and_assets(&key,&row,&assets)?;
    Ok(row)
}

#[cfg(test)]
mod tests{
    use super::*;
    fn store()->Store{Store::test_memory().unwrap()}
    #[test]fn local_steam_lifecycle_preserves_old_contract(){
        let db=store();let args=vec![json!("steam"),json!("123"),json!("Example"),json!("Windows")];
        add_catalogue(&db,&args,false).unwrap();
        let k="steam:123";assert_eq!(game(&db,k).unwrap()["platform"],"Windows");
        let g=vec![json!("steam"),json!("123")];
        edit(&db,"addGameToFavorites",&g,false,false,false).unwrap();
        let mut hide=g.clone();hide.extend([json!("isConcealed"),json!(true)]);
        assert_eq!(edit(&db,"setGameVisibility",&hide,false,false,false).unwrap()["isConcealed"],true);
        assert!(db.library(false).unwrap().as_array().unwrap().is_empty());
        let mut time=g.clone();time.push(json!(12.5));
        edit(&db,"changeGamePlayTime",&time,false,false,false).unwrap();
        assert_eq!(displayed_playtime(&game(&db,k).unwrap()),12_500);
        assert!(edit(&db,"removeGameFromLibrary",&g,false,true,false).is_err());
        assert!(edit(&db,"removeGameFromLibrary",&g,false,false,true).is_err());
        edit(&db,"removeGameFromLibrary",&g,false,false,false).unwrap();
        assert!(db.library(true).unwrap().as_array().unwrap().is_empty());
        add_catalogue(&db,&args,false).unwrap();
        assert_eq!(game(&db,k).unwrap()["favorite"],true);
        assert_eq!(displayed_playtime(&game(&db,k).unwrap()),12_500);
    }
    #[test]fn custom_uses_native_picker_and_prevents_duplicate(){
        let dir=tempfile::tempdir().unwrap();let path=dir.path().join("game.exe");
        std::fs::write(&path,b"fixture").unwrap();let path=path.to_str().unwrap();
        let args=vec![json!("Example"),json!(path),json!(""),json!(""),json!("")];
        let db=store();assert!(add_custom(&db,&args,false).is_err());
        let g=add_custom(&db,&args,true).unwrap();assert_eq!(g["shop"],"custom");
        assert!(add_custom(&db,&args,true).is_err());
        let id=g["objectId"].as_str().unwrap();
        rename_custom(&db,&json!({"shop":"custom","objectId":id,"title":"Renamed"}),false).unwrap();
        assert_eq!(db.library(true).unwrap()[0]["title"],"Renamed");
    }
    #[test]fn managed_or_cloud_launch_is_not_silently_bypassed(){
        for g in [json!({"shop":"steam","source":"steam"}),json!({"shop":"epic"}),json!({"shop":"custom","automaticCloudSync":true}),json!({"shop":"custom","objectId":"ubisoft-87"})]{
            assert!(check_launchable(&g).is_err());
        }
        assert!(check_launchable(&json!({"shop":"custom","automaticCloudSync":false})).is_ok());
    }
}

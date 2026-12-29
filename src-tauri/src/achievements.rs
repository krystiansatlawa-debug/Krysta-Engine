// Read genuine catalogue definitions and authenticated user's unlocks.
use crate::{Backend,store::Store};
use serde_json::{json,Value};
use std::collections::{BTreeMap,HashMap};
type Result<T>=std::result::Result<T,String>;
fn err(e:impl std::fmt::Display)->String{e.to_string()}
fn name(row:&Value)->Option<&str>{row["name"].as_str().filter(|s|!s.trim().is_empty()&&s.len()<=512)}
fn field_text(row:&Value,key:&str)->String{row[key].as_str().unwrap_or("").to_owned()}
fn time(row:&Value)->Option<u64>{row["unlockTime"].as_u64().filter(|t|*t>0)}
fn rows(v:&Value)->Result<&Vec<Value>>{v.as_array().ok_or("Invalid achievement response".into())}
fn merge(defs:&Value,remote:&Value)->Result<Value>{
    let mut by_name=BTreeMap::new();let mut unlocked=HashMap::new();
    for row in rows(remote)?{
        if let Some(n)=name(row){
            let k=n.to_uppercase();
            if time(row).is_some(){unlocked.insert(k.clone(),row);}
            by_name.insert(k,row.clone());
        }
    }
    for def in rows(defs)?{
        if let Some(n)=name(def){by_name.insert(n.to_uppercase(),def.clone());}
    }
    let mut result=Vec::new();
    for (key,row) in by_name{
        let Some(n)=name(&row)else{continue};
        let icon=field_text(&row,"icon");
        let gray=field_text(&row,"icongray");
        let mut row=json!({"name":n,"displayName":row["displayName"].as_str().filter(|s|!s.is_empty()).unwrap_or(n),"description":field_text(&row,"description"),"icon":icon,"icongray":if gray.is_empty()||gray.ends_with('/') {icon}else{gray},"hidden":row["hidden"].as_bool().unwrap_or(false),"points":row["points"],"unlocked":false,"unlockTime":null});
        if let Some(award)=unlocked.get(&key){
            row["unlocked"]=json!(true);row["unlockTime"]=json!(time(award));row["imageUrl"]=award["imageUrl"].clone();row["source"]=award["source"].clone();row["unlockedOn"]=award["unlockedOn"].clone();
        }
        result.push(row);
    }
    result.sort_by(|a,b|b["unlocked"].as_bool().cmp(&a["unlocked"].as_bool()).then_with(||b["unlockTime"].as_u64().cmp(&a["unlockTime"].as_u64())).then_with(||a["hidden"].as_bool().cmp(&b["hidden"].as_bool())));
    Ok(json!(result))
}
fn language(db:&Store)->Result<String>{
    let value=db.get("","language")?;let prefs=db.get("","userPreferences")?;
    let lang=value.as_str().or(prefs["language"].as_str()).unwrap_or("en");
    let primary=lang.split(['-','_']).next().unwrap_or("en");
    Ok(if primary.len()<=8&&primary.bytes().all(|c|c.is_ascii_alphabetic()) {primary.to_lowercase()}else{"en".into()})
}
pub async fn get(state:&Backend,args:&[Value])->Result<Value>{
    let id=args.first().and_then(Value::as_str).ok_or("Missing achievement object id")?;
    let shop=args.get(1).and_then(Value::as_str).ok_or("Missing achievement shop")?;
    let key=crate::library::key(shop,id)?;
    if !["steam","epic"].contains(&shop){return Err("KRYSTA_NOT_MIGRATED: achievements for this platform".into());}
    let language={let db=state.store.lock().map_err(err)?;language(&db)?};
    let cache_key=format!("{key}:{language}");
    let cached={let db=state.store.lock().map_err(err)?;db.get("achievementDefinitionsNative",&cache_key)?};
    let (definitions,remote,account)=state.hydra.achievement_snapshot(shop,id,&language).await?;
    // Guest-mode Steam cache is isolated from authenticated Hydra profiles.
    let local=if shop=="steam"&&account.is_none(){crate::steam_local::active_user().and_then(|u|crate::steam_local::read(id,u).map(|r|(u,r)))}else{None};
    let definitions=match definitions{
        Ok(v) if v.is_array()=>{
            let db=state.store.lock().map_err(err)?;
            db.put("achievementDefinitionsNative",&cache_key,&v)?;
            v
        }
        _ if cached.is_array()=>cached,
        _ if local.is_some()=>json!([]),
        Ok(_)=>return Err("Invalid achievement catalogue".into()),
        Err(e)=>return Err(e)
    };
    // Not logged in means definitions can be displayed but no remote unlocks
    // are invented. Network errors for a logged-in user are not silently
    // converted into an all-locked account.
    let remote=remote?;
    if state.hydra.owner_scope().await!=account{return Err("Achievement account changed; retry".into());}
    if let Some((user,awards))=local{
        if crate::steam_local::active_user()!=Some(user)||state.hydra.owner_scope().await.is_some(){return Err("Achievement account changed; retry".into());}
        return merge(&definitions,&json!(awards));
    }
    merge(&definitions,&remote)
}
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn only_real_unlock_is_marked_and_remote_extra_rows_are_retained(){
        let result=merge(&json!([{"name":"a","displayName":"Localized","icon":"icon","icongray":"invalid/"},{"name":"b","displayName":"Locked","hidden":true}]),&json!([{"name":"A","unlockTime":123,"displayName":"Remote","imageUrl":"image"},{"name":"b","unlocked":true},{"name":"c","unlockTime":456}])).unwrap();
        assert_eq!(result[0]["name"],"c");assert_eq!(result[1]["displayName"],"Localized");assert_eq!(result[1]["unlocked"],true);assert_eq!(result[1]["imageUrl"],"image");assert_eq!(result[1]["icongray"],"icon");assert_eq!(result[2]["unlocked"],false);
    }
}

#[derive(Clone,Debug,Hash,PartialEq,Eq)]
enum Scope { Hydra(u64,String), Steam(u32) }
async fn scope(state:&Backend)->Option<Scope>{
    match state.hydra.owner_scope().await{Some((g,owner))=>Some(Scope::Hydra(g,owner)),None=>crate::steam_local::active_user().map(Scope::Steam)}
}

// Poll actual account awards only for locally running owned games. Baseline
// established at first successful read; never treat old/unavailable awards as new.
pub fn start_watch(app:tauri::AppHandle){
    use tauri::{Manager,Emitter};
    if std::env::var_os("KRYSTA_SMOKE_REPORT_PATH").is_some(){return;}
    tauri::async_runtime::spawn(async move{
        let mut baseline:HashMap<(Scope,String,u32),(u64,std::collections::HashSet<String>)>=HashMap::new();
        loop{
            tokio::time::sleep(std::time::Duration::from_secs(15)).await;
            let state=app.state::<Backend>();
            let Some(identity)=scope(&state).await else{baseline.clear();continue;};
            let games=match state.processes.lock(){Ok(p)=>p.owned_games(),Err(_)=>continue};
            baseline.retain(|(g,key,pid),_|g==&identity&&games.iter().any(|(k,p)|k==key&&p==pid));
            for (key,pid) in games{
                let Some((shop,id))=key.split_once(':')else{continue};
                if !["steam","epic"].contains(&shop){continue;}
                if let Scope::Steam(user)=&identity{if shop!="steam"||crate::steam_local::read(id,*user).is_none(){continue;}}
                let Ok(data)=get(&state,&[json!(id),json!(shop),json!(true)]).await else{continue};
                if scope(&state).await.as_ref()!=Some(&identity){break;}
                if let Scope::Steam(user)=&identity{if crate::steam_local::read(id,*user).is_none(){continue;}}
                if !state.processes.lock().ok().is_some_and(|mut p|p.key_for_pid(pid).as_deref()==Some(key.as_str())){continue;}
                let Some(rows)=data.as_array()else{continue;};
                let current=rows.iter().filter(|r|r["unlocked"]==true&&time(r).is_some()).filter_map(|r|name(r).map(|n|n.to_uppercase())).collect::<std::collections::HashSet<_>>();
                let slot=(identity.clone(),key.clone(),pid);
                if let Some((started,previous))=baseline.get_mut(&slot){
                    let new=rows.iter().filter(|r|r["unlocked"]==true&&time(r).is_some()&&name(r).is_some_and(|n|!previous.contains(&n.to_uppercase()))&&(!matches!(&identity,Scope::Steam(_))||time(r).is_some_and(|t|t>=started.saturating_sub(5000)))).collect::<Vec<_>>();
                    // Retain already-seen awards despite temporarily partial
                    // server reads; do not generate duplicate capture events.
                    previous.extend(current);
                    if !new.is_empty(){
                        if let Some(window)=app.get_webview_window("main"){
                            let _=window.emit(&format!("on-account-achievements-{id}-{shop}"),json!([data]));
                            let _=window.emit(&format!("on-update-achievements-{id}-{shop}"),json!([data]));
                        }
                        let title=new.iter().filter_map(|r|r["displayName"].as_str()).collect::<Vec<_>>().join(", ");
                        crate::media::on_achievement(app.clone(),&key,&title);
                    }
                }else{baseline.insert(slot,(crate::steam_local::now_ms(),current));}
            }
        }
    });
}

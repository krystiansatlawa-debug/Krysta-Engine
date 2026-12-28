// Real Steam publisher news, scoped to app identity. Cache survives restart.
use crate::{Backend,store::Store};
use reqwest::{Client,Url};
use serde_json::{json,Value};
use std::time::{Duration,SystemTime,UNIX_EPOCH};
use unicode_normalization::{UnicodeNormalization,char::is_combining_mark};
type Result<T>=std::result::Result<T,String>;
const NS:&str="steamNewsCache";
fn now()->u64{SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64}
fn err(e:impl std::fmt::Display)->String{e.to_string()}
fn valid_id(id:&str)->bool{!id.is_empty()&&id.len()<=10&&id.bytes().all(|b|b.is_ascii_digit())}
fn normalized(s:&str)->String{
    s.to_lowercase().replace("(tm)","").replace("(r)","").replace("(c)","").chars().filter(|c|!['™','®','©'].contains(c)).collect::<String>().nfkd().filter(|c|!is_combining_mark(*c)&&c.is_ascii_alphanumeric()).collect()
}
fn text(v:&Value,max:usize)->String{v.as_str().unwrap_or_default().chars().take(max).collect()}
fn category(v:&Value)->&'static str{
    let title=v["title"].as_str().unwrap_or("").to_lowercase();
    let tags=v["tags"].as_array().cloned().unwrap_or_default();
    let has=|words:&[&str]|words.iter().any(|w|title.contains(w));
    if has(&["playtest","closed beta","open beta","publisher sale","free weekend","giveaway","festival","tournament","livestream","community event","in-game event","seasonal event","wyprzedaż","turniej","wydarzenie"]){return "event";}
    if has(&["preview","upcoming","roadmap","coming soon","announcing","announcement","next update","planned"]){return "news";}
    if tags.iter().any(|t|matches!(t.as_str(),Some("patchnotes"|"patch_notes"|"patch-notes"|"hotfix")))||
      has(&["patch notes","release notes","changelog","hotfix","bug fixes","maintenance patch","lista zmian","poprawki błędów"])||
      regex::Regex::new(r"(?i)\b(?:update|patch|version|aktualizacja)\s*#?\s*v?\d").unwrap().is_match(&title)||
      (has(&["update","patch"])&&has(&["now live","now available","released","out now","is live"])){return "patch";}
    if tags.iter().any(|t|matches!(t.as_str(),Some("event"|"events"|"sale"|"promotion"|"playtest"|"livestream"))){return "event";}
    "news"
}
fn parse(app:&str,raw:&Value)->Result<Value>{
    let appnews=&raw["appnews"];
    if appnews["appid"].as_u64().map(|n|n.to_string()).or_else(||appnews["appid"].as_str().map(str::to_owned)).as_deref()!=Some(app){return Err("Steam news app identity mismatch".into());}
    let list=appnews["newsitems"].as_array().ok_or("Invalid Steam news response")?;
    let mut rows=Vec::new();
    for row in list.iter().take(100){
        let Some(id)=row["gid"].as_str().filter(|s|!s.is_empty()&&s.len()<=20&&s.bytes().all(|b|b.is_ascii_digit())) else{continue};
        if row["title"].as_str().is_none()||row["contents"].as_str().is_none(){continue;}
        let Some(date)=row["date"].as_u64().filter(|n|*n>0&&*n<=now()/1000+86400) else{continue};
        let url=row["url"].as_str().filter(|s|Url::parse(s).is_ok_and(|u|matches!(u.scheme(),"https"|"http")&&u.username().is_empty()&&u.password().is_none())).unwrap_or("");
        rows.push(json!({"id":id,"title":text(&row["title"],1000),"date":date,"contents":text(&row["contents"],60000),"url":url,"author":text(&row["author"],250),"category":category(row)}));
    }
    rows.sort_by_key(|r|std::cmp::Reverse(r["date"].as_u64().unwrap_or(0)));
    Ok(json!({"appId":app,"items":rows,"checkedAt":now()}))
}
fn localize(news:&mut Value,raw:&Value,app:&str){
    let Some(events)=raw["events"].as_array() else{return};
    let Some(items)=news["items"].as_array_mut() else{return};
    for event in events{
        if event["appid"].as_u64().map(|n|n.to_string()).or_else(||event["appid"].as_str().map(str::to_owned)).as_deref()!=Some(app)||event["hidden"].as_bool()==Some(true)||event["published"].as_bool()!=Some(true){continue;}
        let body=&event["announcement_body"];
        if body["hidden"].as_bool()==Some(true)||body["banned"].as_bool()==Some(true)||body["language"].as_u64()!=Some(12){continue;}
        let (Some(id),Some(headline),Some(content))=(body["gid"].as_str(),body["headline"].as_str(),body["body"].as_str()) else{continue};
        if headline.trim().is_empty()||content.trim().is_empty(){continue;}
        if let Some(item)=items.iter_mut().find(|i|i["id"].as_str()==Some(id)){
            item["title"]=json!(headline.chars().take(1000).collect::<String>());
            item["contents"]=json!(content.chars().take(60000).collect::<String>());
        }
    }
}
async fn fetch(client:&Client,url:Url,max:usize)->Result<Value>{
    let mut r=client.get(url).send().await.map_err(err)?.error_for_status().map_err(err)?;
    if r.content_length().unwrap_or(0)>max as u64{return Err("Steam news response exceeds limit".into());}
    let mut buf=Vec::new();
    while let Some(chunk)=r.chunk().await.map_err(err)?{
        if buf.len()+chunk.len()>max{return Err("Steam news response exceeds limit".into());}
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).map_err(err)
}
async fn resolve(client:&Client,id:&str,title:&str)->Result<Option<String>>{
    if valid_id(id){return Ok(Some(id.to_owned()));}
    let title=title.chars().take(200).collect::<String>();
    if normalized(&title).is_empty(){return Ok(None);}
    let mut url=Url::parse("https://store.steampowered.com/api/storesearch/").map_err(err)?;
    url.query_pairs_mut().append_pair("term",&title).append_pair("l","english").append_pair("cc","US");
    let raw=fetch(client,url,2_000_000).await?;
    let mut found=raw["items"].as_array().ok_or("Invalid Steam search response")?.iter().filter_map(|row|{
        if normalized(row["name"].as_str()?)!=normalized(&title){return None;}
        let id=row["id"].as_u64()?.to_string();
        valid_id(&id).then_some(id)
    });
    let first=found.next();
    if found.next().is_some(){Ok(None)}else{Ok(first)}
}
pub async fn read(state:&Backend,args:&[Value])->Result<Value>{
    let id=args.first().and_then(Value::as_str).unwrap_or("");
    let title=args.get(1).and_then(Value::as_str).unwrap_or("");
    let count=if args.get(2).and_then(Value::as_u64)==Some(12){12}else{100};
    let pl={let db=state.store.lock().map_err(err)?;let lang=db.get("","language")?;let prefs=db.get("","userPreferences")?;lang.as_str().or(prefs["language"].as_str()).unwrap_or("pl").to_lowercase().starts_with("pl")};
    let client=Client::builder().timeout(Duration::from_secs(16)).redirect(reqwest::redirect::Policy::none()).build().map_err(err)?;
    let Some(app)=resolve(&client,id,title).await? else{return Ok(json!({"appId":null,"items":[]}));};
    let key=format!("{app}:{}:{count}",if pl{"pl"}else{"en"});
    let cached={let db=state.store.lock().map_err(err)?;db.get(NS,&key)?};
    if cached.is_object()&&now().saturating_sub(cached["checkedAt"].as_u64().unwrap_or(0))<300_000{return Ok(cached);}
    if !state.processes.lock().map_err(err)?.rows().as_array().is_none_or(|a|a.is_empty()){
        return if cached.is_object(){Ok(cached)}else{Err("News paused during gameplay".into())};
    }
    let mut url=Url::parse("https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/").map_err(err)?;
    url.query_pairs_mut().append_pair("appid",&app).append_pair("count",&count.to_string()).append_pair("maxlength","0").append_pair("feeds","steam_community_announcements");
    let mut news=match fetch(&client,url,12_000_000).await.and_then(|v|parse(&app,&v)){
        Ok(v)=>v,Err(_) if cached.is_object()=>return Ok(cached),Err(e)=>return Err(e)
    };
    if pl{
        let ids=news["items"].as_array().unwrap().iter().filter_map(|r|r["id"].as_str()).collect::<Vec<_>>().join(",");
        if !ids.is_empty(){
            let mut url=Url::parse("https://store.steampowered.com/events/ajaxgetbatchedpartnerevent/").map_err(err)?;
            url.query_pairs_mut().append_pair("announcement_gids",&ids).append_pair("lang_list","12_0").append_pair("l","polish").append_pair("origin","https://store.steampowered.com");
            if let Ok(raw)=fetch(&client,url,12_000_000).await{localize(&mut news,&raw,&app);}
        }
    }
    let db=state.store.lock().map_err(err)?;
    db.put(NS,&key,&news)?;
    let entries=db.list(NS,true)?;
    if let Some(rows)=entries.as_array(){
        if rows.len()>128{
            if let Some(old)=rows.iter().min_by_key(|r|r[1]["checkedAt"].as_u64().unwrap_or(0)).and_then(|r|r[0].as_str()){db.del(NS,old)?;}
        }
    }
    Ok(news)
}
pub fn history(db:&Store)->Result<Value>{
    let mut result=Vec::new();let mut seen=std::collections::HashSet::new();
    let games=db.library(true)?;
    let news=db.list(NS,false)?;
    for game in games.as_array().into_iter().flatten(){
        let shop=game["shop"].as_str().unwrap_or("");
        let id=game["objectId"].as_str().unwrap_or("");
        let app=if game["catalogueGame"]["shop"]=="steam"{game["catalogueGame"]["objectId"].as_str().unwrap_or("")}else if shop=="steam"{id}else{""};
        if !valid_id(app){continue;}
        for cache in news.as_array().into_iter().flatten().filter(|r|r["appId"].as_str()==Some(app)){
            for row in cache["items"].as_array().into_iter().flatten().filter(|r|r["category"]=="patch").take(12){
                let Some(news_id)=row["id"].as_str()else{continue};
                if !seen.insert(format!("{shop}:{id}:{news_id}")){continue;}
                let Some(date)=row["date"].as_i64().and_then(|n|chrono::DateTime::from_timestamp(n,0))else{continue};
                result.push(json!({"shop":shop,"id":id,"newsId":news_id,"title":row["title"],"publishedAt":date.to_rfc3339()}));
            }
        }
    }
    result.sort_by(|a,b|b["publishedAt"].as_str().cmp(&a["publishedAt"].as_str()));result.truncate(256);
    Ok(json!(result))
}
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn identity_category_and_localization(){
        let raw=json!({"appnews":{"appid":620,"newsitems":[{"gid":"1","title":"Patch notes","contents":"Original","date":1700000000,"url":"javascript:bad()"},{"gid":"2","title":"Free weekend update","contents":"Event","date":1700000100}]}});
        assert!(parse("123",&raw).is_err());
        let mut result=parse("620",&raw).unwrap();
        assert_eq!(result["items"][0]["category"],"event");assert_eq!(result["items"][1]["category"],"patch");assert_eq!(result["items"][1]["url"],"");
        localize(&mut result,&json!({"events":[{"appid":621,"published":true,"announcement_body":{"gid":"1","language":12,"headline":"Wrong","body":"Wrong"}},{"appid":620,"published":true,"announcement_body":{"gid":"1","language":12,"headline":"Aktualizacja","body":"Treść"}}]}),"620");
        assert_eq!(result["items"][1]["title"],"Aktualizacja");
        assert_eq!(normalized("Portal™ 2"),"portal2");
    }
}

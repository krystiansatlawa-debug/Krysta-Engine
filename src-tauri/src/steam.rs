// Native read-only Steam catalogue. No store purchasing or price information.
use reqwest::{Client, Url};
use scraper::{Html, Selector, ElementRef};
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, sync::Mutex, time::{Duration, SystemTime, UNIX_EPOCH}};
type Result<T> = std::result::Result<T,String>;
const PAGE: usize = 24;
fn err(e: impl std::fmt::Display) -> String { e.to_string() }
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }

pub struct Catalogue { client: Client, cache: Mutex<HashMap<String,Value>> }
impl Catalogue {
    pub fn new() -> Result<Self> {
        let client=Client::builder().timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("Krysta/1.0.77 (Windows Steam catalogue)").build().map_err(err)?;
        Ok(Self { client,cache:Mutex::new(HashMap::new()) })
    }
    pub async fn details(&self,id:&str,language:&str)->Result<Value>{
        if !valid_id(id){return Err("Invalid Steam app id".into());}
        let mut url=Url::parse("https://store.steampowered.com/api/appdetails").map_err(err)?;
        url.query_pairs_mut().append_pair("appids",id).append_pair("l",steam_language(language)).append_pair("cc","PL");
        let mut response=self.client.get(url).send().await.map_err(err)?.error_for_status().map_err(err)?;
        if response.content_length().unwrap_or(0)>4_000_000{return Err("Steam app response too large".into());}
        let mut body=Vec::new();
        while let Some(chunk)=response.chunk().await.map_err(err)?{
            if body.len()+chunk.len()>4_000_000{return Err("Steam app response too large".into());}
            body.extend_from_slice(&chunk);
        }
        let raw:Value=serde_json::from_slice(&body).map_err(err)?;
        parse_details(id,steam_language(language),&raw)
    }
    pub async fn page(&self, args: &[Value]) -> Result<Value> {
        let mode=args.first().and_then(Value::as_str).ok_or("Missing catalogue mode")?;
        let query=args.get(1).and_then(Value::as_str).ok_or("Missing search query")?;
        let offset=args.get(2).and_then(Value::as_u64).filter(|n|*n<=1_000_000).ok_or("Invalid offset")? as usize;
        let tag=match args.get(3) { None|Some(Value::Null)=>None, Some(v)=>Some(v.as_u64().filter(|n|*n>0&&*n<=1_000_000).ok_or("Invalid tag")?) };
        let lang=if args.get(4).and_then(Value::as_str)==Some("polish") {"polish"}else{"english"};
        let force=args.get(5).and_then(Value::as_bool).unwrap_or(false);
        let url=make_url(mode,query,offset,tag,lang)?;
        let key=format!("{}#{}",url,offset);
        let cached=self.cache.lock().map_err(err)?.get(&key).cloned();
        if let Some(ref page)=cached {
            let age=now().saturating_sub(page["checkedAt"].as_u64().unwrap_or(0));
            if age<15_000 || (!force && age<300_000) {return Ok(page.clone());}
        }
        let result=async {
            let mut response=self.client.get(url).send().await.map_err(err)?.error_for_status().map_err(err)?;
            if response.content_length().unwrap_or(0)>2_000_000 { return Err("Steam response too large".into()); }
            let mut raw=Vec::new();
            while let Some(chunk)=response.chunk().await.map_err(err)? {
                if raw.len()+chunk.len()>2_000_000 { return Err("Steam response too large".into()); }
                raw.extend_from_slice(&chunk);
            }
            let raw=String::from_utf8_lossy(&raw);
            let (games,total)=parse_page(mode,&raw,offset)?;
            if total>offset && games.is_empty(){return Err("Steam catalogue format changed".into());}
            Ok::<Value,String>(json!({"games":games,"total":total,"offset":offset,"checkedAt":now()}))
        }.await;
        match result {
            Ok(p)=>{
                let mut cache=self.cache.lock().map_err(err)?;
                if cache.len()>=24 { if let Some(old)=cache.iter().min_by_key(|(_,p)|p["checkedAt"].as_u64()).map(|(k,_)|k.clone()){cache.remove(&old);} }
                cache.insert(key,p.clone()); Ok(p)
            }
            Err(e)=>cached.ok_or(e),
        }
    }
}
pub fn page_cache_key(args:&[Value])->Result<String>{
    let mode=args.first().and_then(Value::as_str).ok_or("Missing catalogue mode")?;
    let query=args.get(1).and_then(Value::as_str).ok_or("Missing search query")?;
    let offset=args.get(2).and_then(Value::as_u64).filter(|n|*n<=1_000_000).ok_or("Invalid offset")? as usize;
    let tag=match args.get(3){None|Some(Value::Null)=>None,Some(v)=>Some(v.as_u64().filter(|n|*n>0&&*n<=1_000_000).ok_or("Invalid tag")?)};
    let lang=if args.get(4).and_then(Value::as_str)==Some("polish"){"polish"}else{"english"};
    Ok(format!("{}#{offset}",make_url(mode,query,offset,tag,lang)?))
}
fn make_url(mode:&str,query:&str,offset:usize,tag:Option<u64>,lang:&str)->Result<Url>{
    if query.chars().count()>200 || !["featured","trending","new","upcoming","top","played","rated","alphabetical","all"].contains(&mode){return Err("Invalid catalogue request".into());}
    let mut url=Url::parse(match mode {"featured"=>"https://store.steampowered.com/api/featured/","played"=>"https://store.steampowered.com/charts/mostplayed",_=>"https://store.steampowered.com/search/results/"}).map_err(err)?;
    {
        let mut p=url.query_pairs_mut();
        p.append_pair("l",lang);
        if mode!="played" {p.append_pair("cc","PL");}
        if mode!="featured" && mode!="played" {
            p.append_pair("query","").append_pair("start",&offset.to_string()).append_pair("count","24").append_pair("infinite","1").append_pair("category1","998");
            if !query.trim().is_empty(){p.append_pair("term",query.trim());}
            if let Some(tag)=tag{p.append_pair("tags",&tag.to_string());}
            match mode {
                "trending"=>{p.append_pair("filter","popularnew");},
                "new"=>{p.append_pair("filter","released").append_pair("sort_by","Released_DESC");},
                "upcoming"=>{p.append_pair("filter","popularcomingsoon");},
                "top"=>{p.append_pair("filter","topsellers");},
                "rated"=>{p.append_pair("sort_by","Reviews_DESC");},
                "alphabetical"=>{p.append_pair("sort_by","Name_ASC");},
                _=>{}
            }
        }
    }
    Ok(url)
}
fn valid_id(id:&str)->bool{!id.is_empty()&&id.len()<=10&&id.bytes().all(|b|b.is_ascii_digit())}
fn app_id(link:&str)->Option<&str>{
    let rest=link.strip_prefix("https://store.steampowered.com/app/")?;
    let id=rest.split('/').next()?;
    valid_id(id).then_some(id)
}
fn art(id:&str,candidates:&[&str])->String {
    for s in candidates {
        let candidate=if s.starts_with("//"){format!("https:{s}")}else{s.to_string()};
        if let Ok(url)=Url::parse(&candidate){
            let host=url.host_str().unwrap_or("");
            if url.scheme()=="https" && url.username().is_empty() && url.password().is_none() && url.port().is_none() &&
              ["shared.fastly.steamstatic.com","shared.akamai.steamstatic.com","cdn.fastly.steamstatic.com","cdn.akamai.steamstatic.com","cdn.cloudflare.steamstatic.com","cdn.steamstatic.com","store.akamai.steamstatic.com","store.fastly.steamstatic.com","steamcdn-a.akamaihd.net","shared.cloudflare.steamstatic.com"].contains(&host) &&
              url.path().contains(&format!("/apps/{id}/")) && [".jpg",".jpeg",".png",".webp"].iter().any(|ext|url.path().to_ascii_lowercase().ends_with(*ext)) {
                return url.to_string();
            }
        }
    }
    format!("https://cdn.akamai.steamstatic.com/steam/apps/{id}/header.jpg")
}
fn sel(s:&str)->Selector{Selector::parse(s).expect("static selector")}
fn txt(el:ElementRef<'_>,limit:usize)->String{el.text().collect::<String>().trim().chars().take(limit).collect()}
fn row_art(row:ElementRef<'_>,id:&str)->String{
    let img=row.select(&sel(".search_capsule img, img")).next();
    art(id,&[img.and_then(|e|e.value().attr("data-src")).unwrap_or(""),img.and_then(|e|e.value().attr("src")).unwrap_or("")])
}
fn parse_page(mode:&str,raw:&str,offset:usize)->Result<(Vec<Value>,usize)> {
    let mut seen=HashSet::new();
    let mut games=Vec::new();
    if mode=="played" {
        let doc=Html::parse_document(raw);
        for row in doc.select(&sel("tr")){
            let cells:Vec<_>=row.select(&sel("td")).collect();
            if cells.len()<5||!txt(cells[0],10).bytes().all(|b|b.is_ascii_digit())||txt(cells[0],10).is_empty(){continue;}
            let link=row.select(&sel("a[href]")).find(|a|a.value().attr("href").and_then(app_id).is_some()&&!txt(*a,250).is_empty());
            let Some(link)=link else{continue};
            let id=link.value().attr("href").and_then(app_id).unwrap();
            if !seen.insert(id.to_string()){continue;}
            games.push(json!({"id":id,"title":txt(link,250),"image":row_art(row,id),"release":"","review":"","players":txt(cells[cells.len()-2],40)}));
            if games.len()>=100{break;}
        }
        if games.is_empty(){return Err("Steam charts format unavailable".into());}
        let total=games.len();
        return Ok((games.into_iter().skip(offset).take(PAGE).collect(),total));
    }
    let data:Value=serde_json::from_str(raw).map_err(err)?;
    if mode=="featured" {
        let rows=data["featured_win"].as_array().ok_or("Invalid featured catalogue")?;
        for entry in rows.iter().chain(data["large_capsules"].as_array().into_iter().flatten()) {
            let id=entry["id"].as_str().map(str::to_owned).or_else(||entry["id"].as_u64().map(|n|n.to_string())).unwrap_or_default();
            let Some(title)=entry["name"].as_str() else{continue};
            if !valid_id(&id)||title.trim().is_empty()||(!entry["type"].is_null()&&entry["type"].as_i64()!=Some(0))||!seen.insert(id.clone()){continue;}
            games.push(json!({"id":id,"title":title.chars().take(250).collect::<String>(),"image":art(&id,&["large_capsule_image","header_image","small_capsule_image"].map(|k|entry[k].as_str().unwrap_or(""))),"release":"","review":""}));
            if games.len()>=PAGE{break;}
        }
        let total=games.len(); return Ok((games,total));
    }
    let total=data["total_count"].as_u64().ok_or("Invalid Steam total")? as usize;
    let doc=Html::parse_fragment(data["results_html"].as_str().ok_or("Invalid Steam results")?);
    for row in doc.select(&sel("a.search_result_row")){
        let Some(id)=row.value().attr("href").and_then(app_id) else{continue};
        let title=row.select(&sel(".title")).next().map(|e|txt(e,250)).unwrap_or_default();
        if title.is_empty()||!seen.insert(id.to_string()){continue;}
        let release=row.select(&sel(".search_released")).next().map(|e|txt(e,100)).unwrap_or_default();
        let review=row.select(&sel(".search_review_summary")).next().and_then(|e|e.value().attr("data-tooltip-html")).map(|v| {
            let first=v.split("<br").next().unwrap_or("");
            Html::parse_fragment(first).root_element().text().collect::<String>().trim().chars().take(100).collect::<String>()
        }).unwrap_or_default();
        games.push(json!({"id":id,"title":title,"image":row_art(row,id),"release":release,"review":review}));
        if games.len()>=PAGE {break;}
    }
    Ok((games,total))
}
pub fn steam_language(lang:&str)->&'static str{
    match lang.to_ascii_lowercase().split(['-','_']).next().unwrap_or("en"){
        "pl"|"polish"=>"polish","de"|"german"=>"german","fr"|"french"=>"french",
        "es"|"spanish"=>"spanish","it"|"italian"=>"italian","pt"|"portuguese"=>"portuguese",
        "ru"|"russian"=>"russian","uk"|"ukrainian"=>"ukrainian","ja"|"japanese"=>"japanese",
        "ko"|"koreana"=>"koreana","zh"|"schinese"=>"schinese","tr"|"turkish"=>"turkish",
        "cs"|"czech"=>"czech","nl"|"dutch"=>"dutch","sv"|"swedish"=>"swedish",
        "fi"|"finnish"=>"finnish","no"|"norwegian"=>"norwegian","da"|"danish"=>"danish",
        "hu"|"hungarian"=>"hungarian","ro"|"romanian"=>"romanian","bg"|"bulgarian"=>"bulgarian",
        "el"|"greek"=>"greek","th"|"thai"=>"thai","vi"|"vietnamese"=>"vietnamese",
        _=>"english"
    }
}
fn official_media(value:&Value)->Option<String>{
    let s=value.as_str()?;
    let candidate=if s.starts_with("//"){format!("https:{s}")}else{s.to_owned()};
    let u=Url::parse(&candidate).ok()?;
    let host=u.host_str()?;
    let steam_host=host=="steamstatic.com"||host.ends_with(".steamstatic.com")||
      matches!(host,"steamcdn-a.akamaihd.net"|"media.steampowered.com"|"video.steampowered.com"|"cdn.steamstatic.com");
    if u.scheme()!="https"||!u.username().is_empty()||u.password().is_some()||u.port().is_some()||!steam_host{return None;}
    Some(u.to_string())
}
fn safe_html(value:&Value)->String{
    // Strip scripts, handlers, executable URI schemes and unsafe markup before
    // retaining rich text in the legacy game's HTML description controls.
    ammonia::clean(value.as_str().unwrap_or(""))
}
fn plain_list(value:&Value)->Vec<String>{
    value.as_array().into_iter().flatten().filter_map(Value::as_str).take(100)
      .map(|s|s.chars().take(250).collect()).collect()
}
fn requirements(value:&Value)->Value{
    json!({"minimum":safe_html(&value["minimum"]),"recommended":safe_html(&value["recommended"])})
}
fn parse_details(id:&str,language:&str,raw:&Value)->Result<Value>{
    let entry=&raw[id];
    if entry["success"].as_bool()!=Some(true){return Ok(Value::Null);}
    let data=&entry["data"];
    if data["steam_appid"].as_u64().map(|n|n.to_string()).as_deref()!=Some(id){return Err("Steam returned a different app".into());}
    if data["type"].as_str()!=Some("game"){return Ok(Value::Null);}
    let name=data["name"].as_str().filter(|s|!s.trim().is_empty()).ok_or("Steam game name unavailable")?;
    let genres=data["genres"].as_array().into_iter().flatten().filter_map(|row|Some(json!({"id":row["id"].as_str()?,"name":row["description"].as_str()?}))).take(100).collect::<Vec<_>>();
    let categories=data["categories"].as_array().into_iter().flatten().filter_map(|row|Some(json!({"id":row["id"].as_u64()?,"description":row["description"].as_str()?}))).take(100).collect::<Vec<_>>();
    let screenshots=data["screenshots"].as_array().into_iter().flatten().filter_map(|s|Some(json!({"id":s["id"].as_u64()?,"path_thumbnail":official_media(&s["path_thumbnail"])?,"path_full":official_media(&s["path_full"])?}))).take(64).collect::<Vec<_>>();
    let movies=data["movies"].as_array().into_iter().flatten().filter_map(|m|{
        let thumbnail=official_media(&m["thumbnail"])?;
        let mut movie=json!({"id":m["id"].as_u64()?,"thumbnail":thumbnail,"name":m["name"].as_str().unwrap_or(""),"highlight":m["highlight"].as_bool().unwrap_or(false)});
        let mut playable=false;
        for kind in ["mp4","webm"]{
            let max=official_media(&m[kind]["max"]);let small=official_media(&m[kind]["480"]);
            if let Some(max)=max.or_else(||small.clone()){
                let small=small.unwrap_or_else(||max.clone());
                movie[kind]=json!({"max":max,"480":small});playable=true;
            }
        }
        for kind in ["dash_av1","dash_h264","hls_h264"]{
            if let Some(url)=official_media(&m[kind]){movie[kind]=json!(url);playable=true;}
        }
        // Only metadata is returned; the backend never downloads or embeds trailers.
        playable.then_some(movie)
    }).take(24).collect::<Vec<_>>();
    let header=official_media(&data["header_image"]);
    let capsule=official_media(&data["capsule_imagev5"]).or_else(||official_media(&data["capsule_image"])).or_else(||header.clone());
    let hero=official_media(&data["background_raw"]).or_else(||header.clone());
    let assets=json!({"objectId":id,"shop":"steam","title":name,"iconUrl":null,"libraryHeroImageUrl":hero,
        "libraryImageUrl":capsule,"logoImageUrl":null,"logoPosition":null,"coverImageUrl":capsule,"downloadSources":[],"updatedAt":now()});
    // Deliberately keep only game information, no prices, packages or discounts.
    Ok(json!({"objectId":id,"name":name,"steam_appid":data["steam_appid"],"descriptionLanguage":language,
        "detailed_description":safe_html(&data["detailed_description"]),"about_the_game":safe_html(&data["about_the_game"]),
        "short_description":safe_html(&data["short_description"]),"supported_languages":safe_html(&data["supported_languages"]),
        "developers":plain_list(&data["developers"]),"publishers":plain_list(&data["publishers"]),
        "genres":genres,"categories":categories,"screenshots":screenshots,"movies":movies,
        "controller_support":data["controller_support"].as_str().filter(|s|matches!(*s,"full"|"partial")),
        "pc_requirements":requirements(&data["pc_requirements"]),"mac_requirements":requirements(&data["mac_requirements"]),
        "linux_requirements":requirements(&data["linux_requirements"]),
        "release_date":{"coming_soon":data["release_date"]["coming_soon"].as_bool().unwrap_or(false),"date":data["release_date"]["date"].as_str().unwrap_or("")},
        "content_descriptors":{"ids":data["content_descriptors"]["ids"].as_array().into_iter().flatten().filter_map(Value::as_u64).collect::<Vec<_>>()},
        "assets":assets,"updatedAt":now()}))
}
#[cfg(test)]
mod tests{
    use super::*;
    #[tokio::test]
    #[ignore="requires the live public Steam store; run separately"]
    async fn live_public_steam_details(){
        let result=Catalogue::new().unwrap().details("620","polish").await.expect("Public Steam appdetails unavailable");
        assert_eq!(result["steam_appid"],620,"Steam didn't return the known public app");
        assert!(result["name"].as_str().is_some_and(|s|!s.is_empty()));
    }
    #[test]fn details_only_verified_app_fields_no_prices_or_script(){
        let data=json!({"123":{"success":true,"data":{"type":"game","steam_appid":123,"name":"Fixture","detailed_description":"<p>Description</p><script>bad()</script><a href='javascript:bad()'>x</a>",
            "genres":[{"id":"1","description":"Action"}],"header_image":"https://cdn.akamai.steamstatic.com/steam/apps/123/header.jpg",
            "price_overview":{"final":999},"screenshots":[{"id":1,"path_thumbnail":"https://not-steam.invalid/image.jpg","path_full":"https://not-steam.invalid/image.jpg"}]}}});
        let detail=parse_details("123","polish",&data).unwrap();
        assert_eq!(detail["objectId"],"123");assert_eq!(detail["genres"][0]["name"],"Action");
        assert!(!detail["detailed_description"].as_str().unwrap().contains("<script"));
        assert!(!detail["detailed_description"].as_str().unwrap().contains("javascript:"));
        assert!(detail.get("price_overview").is_none());assert_eq!(detail["screenshots"],json!([]));
        assert!(detail["assets"]["libraryHeroImageUrl"].as_str().unwrap().starts_with("https://cdn.akamai.steamstatic.com/"));
        assert!(parse_details("999","english",&data).unwrap().is_null());
        assert_eq!(steam_language("pl-PL"),"polish");
    }
    #[test] fn only_steam_games_and_no_prices(){
        let html=r#"<a class="search_result_row" href="https://store.steampowered.com/app/123/Game/"><span class="title">Real &amp; Game</span><div class="search_released">2026</div><div>19 PLN</div></a><a class="search_result_row" href="https://other.invalid/app/12/"><span class="title">Bad</span></a>"#;
        let (g,t)=parse_page("all",&json!({"results_html":html,"total_count":1}).to_string(),0).unwrap();
        assert_eq!(t,1);assert_eq!(g.len(),1);assert_eq!(g[0]["title"],"Real & Game");assert!(g[0].get("price").is_none());
    }
    #[test] fn url_encodes_filters_and_rejects_bad_modes(){
        let u=make_url("new","a&b",24,Some(19),"polish").unwrap();
        assert_eq!(u.host_str(),Some("store.steampowered.com"));
        assert!(u.as_str().contains("term=a%26b"));assert!(u.as_str().contains("category1=998"));
        assert!(make_url("evil","",0,None,"english").is_err());
    }
}

// Explicitly public Hydra API transport. Account tokens and subscription
// authorization are not migrated yet; never silently downgrade an auth request.
use reqwest::{Client, Url};
use serde_json::{json, Value};
use std::time::Duration;
type Result<T> = std::result::Result<T,String>;
const FALLBACK_API: &str = "https://hydra-api-us-east-1.losbroxas.org";
const MAX_RESPONSE: usize = 8 * 1024 * 1024;

pub struct Hydra { client: Client, base: Url }
impl Hydra {
    pub fn new() -> Result<Self> {
        let endpoint=option_env!("MAIN_VITE_API_URL").filter(|s|!s.trim().is_empty()).unwrap_or(FALLBACK_API);
        let base=Url::parse(endpoint).map_err(|_|"Invalid Hydra API configuration".to_string())?;
        if base.scheme()!="https" || base.host_str().is_none() || !base.username().is_empty() || base.password().is_some() || base.query().is_some() || base.fragment().is_some() {return Err("Invalid Hydra API configuration".into());}
        let client=Client::builder().user_agent(concat!("Hydra Launcher v",env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(20)).redirect(reqwest::redirect::Policy::none())
            .build().map_err(|e|e.to_string())?;
        Ok(Self{client,base})
    }
    pub fn is_staging(&self)->bool { self.base.as_str().contains("staging") }
    pub async fn call(&self,payload:&Value)->Result<Value>{
        let (url,method)=prepare(&self.base,payload)?;
        let options=&payload["options"];
        let timeout=options["timeout"].as_u64().unwrap_or(20_000).clamp(1000,60_000);
        let mut request=self.client.get(url).timeout(Duration::from_millis(timeout));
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
        Ok(if method=="getResponse"{json!({"status":status,"data":data})}else{data})
    }
}
fn prepare<'a>(base:&Url,payload:&'a Value)->Result<(Url,&'a str)> {
    let opts=&payload["options"];
    if opts["needsAuth"].as_bool()!=Some(false){return Err("user-not-logged-in".into());}
    if opts["needsSubscription"].as_bool()==Some(true){return Err("subscription-required".into());}
    let method=payload["method"].as_str().ok_or("Missing Hydra API method")?;
    if method!="get"&&method!="getResponse"{return Err("KRYSTA_NOT_MIGRATED: Hydra write requests".into());}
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
        let mut p=p.clone();p["options"]=json!({});assert_eq!(prepare(&base,&p).unwrap_err(),"user-not-logged-in");
        p["options"]=json!({"needsAuth":false,"needsSubscription":true});assert_eq!(prepare(&base,&p).unwrap_err(),"subscription-required");
        p["options"]=json!({"needsAuth":false});p["method"]=json!("post");assert!(prepare(&base,&p).is_err());
    }
}

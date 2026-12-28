// Google Desktop OAuth: external browser + loopback PKCE, private drive.file
// scope, native credential storage. No access/refresh tokens sent to WebView.
use crate::{credentials::Credentials,desktop};
use base64::{Engine as _,engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client,Url};
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::{io::{Read,Write},net::TcpListener,time::{Duration,Instant}};
use tauri::WebviewWindow;
type Result<T>=std::result::Result<T,String>;
const DRIVE:&str="https://www.googleapis.com/drive/v3/files";
const TOKEN:&str="https://oauth2.googleapis.com/token";
pub struct Google{credentials:Credentials,client:Client,busy:tokio::sync::Mutex<()>}
fn err(e:impl std::fmt::Display)->String{e.to_string()}
fn id_ok(s:&str)->bool{!s.is_empty()&&s.len()<=256&&s.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')}
fn client_pair(id:&str,secret:&str)->Result<Value>{
    let id=id.trim();let secret=secret.trim();
    let prefix=id.strip_suffix(".apps.googleusercontent.com").ok_or("Invalid Google Desktop OAuth client ID")?;
    if !id_ok(prefix)||secret.is_empty()||secret.len()>512||secret.chars().any(|c|c.is_whitespace()||c.is_control()){return Err("Invalid Google Desktop OAuth client".into());}
    Ok(json!({"clientId":id,"clientSecret":secret}))
}
fn built_in()->Option<Value>{client_pair(option_env!("MAIN_VITE_KRYSTA_GOOGLE_CLIENT_ID")?,option_env!("MAIN_VITE_KRYSTA_GOOGLE_CLIENT_SECRET")?).ok()}
fn from_json(v:&Value)->Result<Value>{
    if v["web"].is_object()||v["installed"]["token_uri"]!=TOKEN{return Err("Wybierz JSON klienta OAuth Desktop, nie aplikacji Web".into());}
    client_pair(v["installed"]["client_id"].as_str().ok_or("Missing client ID")?,v["installed"]["client_secret"].as_str().ok_or("Missing client secret")?)
}
pub fn digest(data:&[u8])->String{format!("{:x}",Sha256::digest(data))}
fn hex(s:&str,n:usize)->bool{s.len()==n&&s.bytes().all(|b|b.is_ascii_hexdigit())}
fn escape(s:&str)->String{s.replace('\\',"\\\\").replace('\'',"\\'")}
fn uuid_ok(s:&str)->bool{uuid::Uuid::parse_str(s).is_ok_and(|v|v.to_string()==s)}
pub fn verify_manifest(v:&Value,id:&str)->Result<()>{
    if !uuid_ok(id)||v["id"].as_str()!=Some(id)||v["createdAt"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok()).is_none(){return Err("Invalid snapshot manifest".into());}
    let rows=v["files"].as_array().filter(|r|!r.is_empty()&&r.len()<=5000).ok_or("Invalid snapshot files")?;
    let mut names=std::collections::HashSet::new();let mut total=0u64;
    for f in rows{
        let name=f["name"].as_str().filter(|s|!s.is_empty()&&s.len()<=12&&s.bytes().all(|b|b.is_ascii_digit())).ok_or("Invalid snapshot file name")?;
        if !names.insert(name)||f["original"].as_str().is_none(){return Err("Invalid snapshot entry".into());}
        let size=f["size"].as_u64().filter(|s|*s<=64*1024*1024).ok_or("Invalid snapshot file size")?;
        if !f["sha256"].is_null()&&!f["sha256"].as_str().is_some_and(|s|hex(s,64)){return Err("Invalid snapshot checksum".into());}
        if !f["encoding"].is_null()&&(f["encoding"]!="gzip"||!f["storedSize"].as_u64().is_some_and(|n|n>0&&n<size)){return Err("Invalid snapshot encoding".into());}
        total+=size;if total>5*1024*1024*1024{return Err("Snapshot exceeds size limit".into());}
    }
    Ok(())
}
fn new_random()->String{format!("{}{}",uuid::Uuid::new_v4().simple(),uuid::Uuid::new_v4().simple())}
fn callback(target:&str,state:&str)->Result<String>{
    if !target.starts_with("/callback?")||target.len()>8192{return Err("Invalid callback path".into());}
    let url=Url::parse(&format!("http://127.0.0.1{target}")).map_err(|_|"Invalid callback")?;
    let pairs=url.query_pairs().collect::<Vec<_>>();
    let get=|key:&str| {
        let mut found=pairs.iter().filter(|(k,_)|k==key).map(|(_,v)|v.as_ref());
        let first=found.next();if found.next().is_some(){None}else{first}
    };
    if get("state")!=Some(state){return Err("Invalid OAuth state".into());}
    if get("error").is_some(){return Err("Logowanie Google anulowane lub odrzucone".into());}
    get("code").filter(|c|!c.is_empty()&&c.len()<4096).map(str::to_owned).ok_or("Missing OAuth authorization code".into())
}
fn wait_callback(listener:TcpListener,state:String)->Result<String>{
    listener.set_nonblocking(true).map_err(err)?;
    let limit=Instant::now()+Duration::from_secs(180);
    while Instant::now()<limit{
        match listener.accept(){
            Ok((mut stream,_))=>{
                let _=stream.set_nonblocking(false);
                let _=stream.set_read_timeout(Some(Duration::from_secs(2)));
                let _=stream.set_write_timeout(Some(Duration::from_secs(2)));
                let mut buf=Vec::new();let mut b=[0u8;1024];
                while buf.len()<8192{
                    match stream.read(&mut b){Ok(0)|Err(_)=>break,Ok(n)=>{buf.extend_from_slice(&b[..n]);if buf.windows(4).any(|s|s==b"\r\n\r\n"){break;}}}
                }
                let line=std::str::from_utf8(&buf).unwrap_or("").lines().next().unwrap_or("");
                let target=line.strip_prefix("GET ").and_then(|s|s.split_once(" HTTP/").map(|(p,_)|p));
                let outcome=target.map(|p|callback(p,&state)).unwrap_or_else(||Err("Invalid OAuth request".into()));
                let accepted=outcome.is_ok()||matches!(&outcome,Err(e) if e=="Logowanie Google anulowane lub odrzucone");
                let body=if outcome.is_ok(){"Authorization received. Return to Krysta."}else{"Authorization not completed. Return to Krysta or retry."};
                let status=if accepted{"200 OK"}else{"400 Bad Request"};
                let response=format!("HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len());
                let _=stream.write_all(response.as_bytes());
                if accepted{return outcome;}
            }
            Err(e) if e.kind()==std::io::ErrorKind::WouldBlock=>std::thread::sleep(Duration::from_millis(100)),
            Err(_)=>return Err("Google OAuth callback connection failed".into())
        }
    }
    Err("Google OAuth: upłynął czas oczekiwania na logowanie".into())
}
async fn bounded(r:reqwest::Response,limit:usize)->Result<Value>{
    let status=r.status();if !status.is_success(){return Err(format!("Google API HTTP {}",status.as_u16()));}
    let mut r=r;
    if r.content_length().unwrap_or(0)>limit as u64{return Err("Google response exceeds limit".into());}
    let mut data=Vec::new();
    while let Some(chunk)=r.chunk().await.map_err(|_|"Google response interrupted")?{
        if data.len()+chunk.len()>limit{return Err("Google response exceeds limit".into());}data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_|"Invalid Google API JSON".into())
}
impl Google{
    pub fn new()->Result<Self>{
        Ok(Self{credentials:Credentials::new("google-drive-v1")?,client:Client::builder().timeout(Duration::from_secs(30)).redirect(reqwest::redirect::Policy::none()).build().map_err(err)?,busy:tokio::sync::Mutex::new(())})
    }
    fn stored(&self)->Result<Value>{
        match self.credentials.load()?{Some(s)=>serde_json::from_str(&s).map_err(|_|"Invalid encrypted Google credentials".into()),None=>Ok(Value::Null)}
    }
    fn saved_client(&self)->Result<Option<Value>>{
        let v=self.stored()?;
        Ok(client_pair(v["clientId"].as_str().unwrap_or(""),v["clientSecret"].as_str().unwrap_or("")).ok().or_else(built_in))
    }
    pub fn identity(&self)->Result<String>{
        let v=self.stored()?;
        if v["refreshToken"].as_str().is_none(){return Err("Google Drive is not connected".into());}
        Ok(digest(v.to_string().as_bytes()))
    }
    pub fn status(&self)->Result<Value>{
        let v=self.stored()?;
        Ok(json!({"google":v["refreshToken"].as_str().is_some_and(|s|!s.is_empty()),"synology":false,"googleConfigured":self.saved_client()?.is_some()}))
    }
    async fn token(&self,params:&[(&str,&str)])->Result<Value>{
        let r=self.client.post(TOKEN).form(params).send().await.map_err(|_|"Google OAuth connection failed")?;
        bounded(r,128*1024).await
    }
    async fn probe(&self,token:&str)->Result<()>{
        let r=self.client.get(DRIVE).query(&[("pageSize","1"),("fields","files(id)")]).bearer_auth(token).send().await.map_err(|_|"Google Drive connection failed")?;
        let data=bounded(r,128*1024).await?;
        if !data["files"].is_array(){return Err("Invalid Google Drive file list".into());}
        Ok(())
    }
    pub async fn connect(&self,window:WebviewWindow,force_json:bool)->Result<Value>{
        let _guard=self.busy.try_lock().map_err(|_|"Another Google account operation is running")?;
        let pair=if force_json{None}else{self.saved_client()?};
        let pair=match pair{
            Some(v)=>v,
            None=>{
                let paths=tauri::async_runtime::spawn_blocking(move||desktop::choose(window,json!({"title":"Google OAuth Desktop JSON","properties":["openFile"],"filters":[{"name":"OAuth client JSON","extensions":["json"]}]}))).await.map_err(err)??;
                let Some(path)=paths.first()else{return Ok(json!(false));};
                let info=std::fs::symlink_metadata(path).map_err(err)?;
                if !info.is_file()||info.file_type().is_symlink()||info.len()>128*1024{return Err("Invalid OAuth JSON file".into());}
                let v:Value=serde_json::from_slice(&std::fs::read(path).map_err(err)?).map_err(|_|"Invalid OAuth JSON file")?;
                from_json(&v)?
            }
        };
        let client_id=pair["clientId"].as_str().ok_or("Missing Google client")?;
        let secret=pair["clientSecret"].as_str().ok_or("Missing Google client secret")?;
        let listener=TcpListener::bind("127.0.0.1:0").map_err(|_|"Cannot start local Google OAuth callback")?;
        let redirect=format!("http://127.0.0.1:{}/callback",listener.local_addr().map_err(err)?.port());
        let verifier=new_random();let state=new_random();
        let challenge=URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let mut url=Url::parse("https://accounts.google.com/o/oauth2/v2/auth").map_err(err)?;
        url.query_pairs_mut().extend_pairs([("client_id",client_id),("redirect_uri",&redirect),("response_type","code"),("scope","https://www.googleapis.com/auth/drive.file"),("code_challenge",&challenge),("code_challenge_method","S256"),("state",&state),("access_type","offline"),("prompt","consent")]);
        let code=tauri::async_runtime::spawn_blocking(move||{
            open::that(url.as_str()).map_err(|_|"Nie można otworzyć domyślnej przeglądarki")?;
            wait_callback(listener,state)
        }).await.map_err(err)??;
        let response=self.token(&[("client_id",client_id),("client_secret",secret),("grant_type","authorization_code"),("code",&code),("code_verifier",&verifier),("redirect_uri",&redirect)]).await?;
        let access=response["access_token"].as_str().filter(|s|!s.is_empty()).ok_or("Google access token missing")?;
        let refresh=response["refresh_token"].as_str().filter(|s|!s.is_empty()).ok_or("Google did not grant offline access")?;
        self.probe(access).await?;
        let mut credentials=pair;credentials["refreshToken"]=json!(refresh);
        self.credentials.save(&credentials.to_string())?;
        Ok(json!(true))
    }
    async fn access(&self)->Result<String>{
        let stored=self.stored()?;
        let client=stored["clientId"].as_str().ok_or("Google Drive is not connected")?;
        let secret=stored["clientSecret"].as_str().ok_or("Google Drive is not connected")?;
        let refresh=stored["refreshToken"].as_str().ok_or("Google Drive is not connected")?;
        let token=self.token(&[("client_id",client),("client_secret",secret),("grant_type","refresh_token"),("refresh_token",refresh)]).await?;
        if let Some(new)=token["refresh_token"].as_str().filter(|s|!s.is_empty()&&*s!=refresh){
            let mut next=stored.clone();next["refreshToken"]=json!(new);self.credentials.save(&next.to_string())?;
        }
        token["access_token"].as_str().filter(|s|!s.is_empty()).map(str::to_owned).ok_or("Google access token missing".into())
    }
    pub async fn test(&self)->Result<Value>{
        let _guard=self.busy.try_lock().map_err(|_|"Another Google account operation is running")?;
        let token=self.access().await?;self.probe(&token).await?;
        // User explicitly requested a write test: create one named test object,
        // verify it and delete only that new object.
        let name=format!(".krysta-connection-test-{}",uuid::Uuid::new_v4());
        let result=bounded(self.client.post(DRIVE).query(&[("fields","id")]).bearer_auth(&token).json(&json!({"name":name,"mimeType":"application/octet-stream"})).send().await.map_err(|_|"Google Drive test upload failed")?,128*1024).await?;
        let file=result["id"].as_str().filter(|s|id_ok(s)).ok_or("Invalid Drive test file ID")?;
        let url=format!("{DRIVE}/{file}");
        let verify=async{
            let info=bounded(self.client.get(&url).query(&[("fields","id,name,capabilities(canEdit)")]).bearer_auth(&token).send().await.map_err(|_|"Google Drive test read failed")?,128*1024).await?;
            if info["name"]!=name||info["id"]!=file||info["capabilities"]["canEdit"]!=true{return Err("Google Drive test file verification failed".into());}
            Ok::<(),String>(())
        }.await;
        let cleanup=self.client.delete(&url).bearer_auth(&token).send().await.map_err(|_|"Google Drive test cleanup failed")?;
        if !cleanup.status().is_success()&&cleanup.status().as_u16()!=404{return Err("Google Drive test file could not be deleted".into());}
        verify?;Ok(json!(true))
    }

    async fn list(&self,token:&str,q:&str)->Result<Vec<Value>>{
        let mut out=Vec::new();let mut page=String::new();
        for _ in 0..100{
            let mut query=vec![("q",q),("fields","nextPageToken,files(id,name,size,sha256Checksum)"),("pageSize","100")];
            if !page.is_empty(){query.push(("pageToken",&page));}
            let v=bounded(self.client.get(DRIVE).query(&query).bearer_auth(token).send().await.map_err(|_|"Google Drive list failed")?,2*1024*1024).await?;
            for row in v["files"].as_array().ok_or("Invalid Google Drive list")?{
                if row["id"].as_str().is_some_and(id_ok)&&row["name"].is_string(){out.push(row.clone());}
            }
            let next=v["nextPageToken"].as_str().unwrap_or("");
            if next.is_empty(){return Ok(out);}
            if next==page||out.len()>10_000{return Err("Invalid Google Drive pagination".into());}
            page=next.to_owned();
        }
        Err("Google Drive pagination limit exceeded".into())
    }
    async fn folder(&self,token:&str,name:&str,parent:&str,game:Option<&str>,create:bool)->Result<Option<String>>{
        if !id_ok(parent){return Err("Invalid Google folder identity".into());}
        let filter=if let Some(key)=game{format!("appProperties has {{ key='krystaGameKey' and value='{}' }}",escape(key))}else{format!("name = '{}'",escape(name))};
        let q=format!("trashed = false and mimeType = 'application/vnd.google-apps.folder' and '{parent}' in parents and {filter}");
        let matches=self.list(token,&q).await?;
        if matches.len()>1{return Err("Ambiguous Google Drive folder".into());}
        if let Some(row)=matches.first(){return Ok(row["id"].as_str().map(str::to_owned));}
        if !create{return Ok(None);}
        let mut body=json!({"name":name,"mimeType":"application/vnd.google-apps.folder","parents":[parent]});
        if let Some(key)=game{body["appProperties"]=json!({"krystaGameKey":key});}
        let data=bounded(self.client.post(DRIVE).query(&[("fields","id")]).bearer_auth(token).json(&body).send().await.map_err(|_|"Google folder creation failed")?,128*1024).await?;
        Ok(Some(data["id"].as_str().filter(|s|id_ok(s)).ok_or("Invalid Google folder ID")?.to_owned()))
    }
    async fn snapshot_folders(&self,token:&str,key:&str)->Result<Vec<Value>>{
        if !hex(key,64){return Err("Invalid cloud game identity".into());}
        let mut folders=Vec::new();
        let roots=self.list(token,"trashed = false and mimeType = 'application/vnd.google-apps.folder' and name = 'Krysta Cloud'").await?;
        if roots.len()>1{return Err("Ambiguous legacy Google Drive root".into());}
        if let Some(root)=roots.first(){
            let id=root["id"].as_str().unwrap();
            folders.extend(self.list(token,&format!("trashed = false and '{id}' in parents and mimeType = 'application/vnd.google-apps.folder' and name contains '{key}-'")).await?);
        }
        if let Some(root)=self.folder(token,"Zapisy Krysta","root",None,false).await?{
            if let Some(game)=self.folder(token,"",&root,Some(key),false).await?{
                if let Some(saves)=self.folder(token,"Zapisy gry",&game,None,false).await?{
                    folders.extend(self.list(token,&format!("trashed = false and '{saves}' in parents and mimeType = 'application/vnd.google-apps.folder'")).await?);
                }
            }
        }
        folders.retain(|f|f["name"].as_str().and_then(|s|s.strip_prefix(&format!("{key}-"))).is_some_and(uuid_ok));
        Ok(folders)
    }
    async fn bytes(&self,token:&str,id:&str,limit:usize)->Result<Vec<u8>>{
        if !id_ok(id){return Err("Invalid Google file ID".into());}
        let mut r=self.client.get(format!("{DRIVE}/{id}")).query(&[("alt","media")]).bearer_auth(token).send().await.map_err(|_|"Google file download failed")?;
        if !r.status().is_success(){return Err(format!("Google download HTTP {}",r.status().as_u16()));}
        let mut out=Vec::new();
        if r.content_length().unwrap_or(0)>limit as u64{return Err("Google file exceeds limit".into());}
        while let Some(chunk)=r.chunk().await.map_err(|_|"Google download interrupted")?{if out.len()+chunk.len()>limit{return Err("Google file exceeds limit".into());}out.extend_from_slice(&chunk);}
        Ok(out)
    }
    async fn manifest(&self,token:&str,folder:&str,id:&str)->Result<Option<Value>>{
        let rows=self.list(token,&format!("trashed = false and '{folder}' in parents and name = 'manifest.json'")).await?;
        if rows.len()>1{return Err("Duplicate Google manifest".into());}
        let Some(row)=rows.first()else{return Ok(None);};
        let v:Value=serde_json::from_slice(&self.bytes(token,row["id"].as_str().unwrap(),8*1024*1024).await?).map_err(|_|"Invalid Google manifest JSON")?;
        verify_manifest(&v,id)?;Ok(Some(v))
    }
    pub async fn snapshots(&self,key:&str)->Result<Vec<Value>>{
        let _guard=self.busy.try_lock().map_err(|_|"Google account operation already running")?;
        let token=self.access().await?;
        let mut manifests=Vec::new();let mut ids=std::collections::HashSet::new();
        for f in self.snapshot_folders(&token,key).await?{
            let id=f["name"].as_str().unwrap().strip_prefix(&format!("{key}-")).unwrap();
            if !ids.insert(id.to_owned()){return Err("Ambiguous Google snapshot".into());}
            if let Some(m)=self.manifest(&token,f["id"].as_str().unwrap(),id).await?{manifests.push(m);}
        }
        manifests.sort_by(|a,b|b["createdAt"].as_str().cmp(&a["createdAt"].as_str()));
        Ok(manifests)
    }
    async fn upload(&self,token:&str,folder:&str,name:&str,data:&[u8])->Result<()>{
        let boundary=format!("krysta_{}",new_random());
        let meta=json!({"name":name,"parents":[folder]});
        let mut body=format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
        body.extend_from_slice(data);body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let result=bounded(self.client.post("https://www.googleapis.com/upload/drive/v3/files").query(&[("uploadType","multipart"),("fields","id,size,sha256Checksum")]).header("Content-Type",format!("multipart/related; boundary={boundary}")).bearer_auth(token).body(body).timeout(Duration::from_secs(120)).send().await.map_err(|_|"Google snapshot upload failed")?,128*1024).await?;
        let checksum=digest(data);
        if !result["id"].as_str().is_some_and(id_ok)||result["size"].as_str().and_then(|s|s.parse::<usize>().ok())!=Some(data.len())||result["sha256Checksum"].as_str()!=Some(checksum.as_str()){return Err("Google snapshot checksum mismatch".into());}
        Ok(())
    }
    pub async fn upload_snapshot(&self,key:&str,title:&str,manifest:&Value,staged:&std::path::Path)->Result<()>{
        let _guard=self.busy.try_lock().map_err(|_|"Google account operation already running")?;
        if !hex(key,64){return Err("Invalid game key".into());}
        let id=manifest["id"].as_str().ok_or("Missing snapshot ID")?;
        verify_manifest(manifest,id)?;
        let token=self.access().await?;
        let root=self.folder(&token,"Zapisy Krysta","root",None,true).await?.ok_or("Missing Google root")?;
        let title=title.chars().filter(|c|!c.is_control()).take(300).collect::<String>();
        let game=self.folder(&token,&title,&root,Some(key),true).await?.ok_or("Missing Google game folder")?;
        let saves=self.folder(&token,"Zapisy gry",&game,None,true).await?.ok_or("Missing Google saves folder")?;
        let folder_name=format!("{key}-{id}");
        if self.folder(&token,&folder_name,&saves,None,false).await?.is_some(){return Err("Snapshot already exists".into());}
        let folder=self.folder(&token,&folder_name,&saves,None,true).await?.ok_or("Missing snapshot folder")?;
        // Never retire old copies. An unfinished upload has no manifest and is
        // therefore not advertised as a recoverable snapshot.
        for f in manifest["files"].as_array().unwrap(){
            let name=f["name"].as_str().unwrap();
            let bytes=std::fs::read(staged.join(name)).map_err(err)?;
            let checksum=digest(&bytes);
            if f["size"].as_u64()!=Some(bytes.len() as u64)||f["sha256"].as_str()!=Some(checksum.as_str()){return Err("Staged snapshot is corrupt".into());}
            self.upload(&token,&folder,name,&bytes).await?;
        }
        self.upload(&token,&folder,"manifest.json",manifest.to_string().as_bytes()).await?;
        Ok(())
    }

    pub async fn export_snapshot(&self,keys:&[String],id:&str,root:&std::path::Path)->Result<Value>{
        if !uuid_ok(id){return Err("Invalid recovery snapshot ID".into());}
        let _guard=self.busy.try_lock().map_err(|_|"Google account operation already running")?;
        let token=self.access().await?;
        let mut found=None;
        for key in keys{
            for f in self.snapshot_folders(&token,key).await?{
                if f["name"].as_str()==Some(format!("{key}-{id}").as_str()){
                    if found.is_some(){return Err("Ambiguous recovery snapshot".into());}
                    found=f["id"].as_str().map(str::to_owned);
                }
            }
        }
        let folder=found.ok_or("Snapshot not found")?;
        let mut manifest=self.manifest(&token,&folder,id).await?.ok_or("Incomplete snapshot")?;
        let stage=tempfile::tempdir_in(root).map_err(err)?;
        for entry in manifest["files"].as_array_mut().unwrap(){
            let name=entry["name"].as_str().unwrap();
            let size=entry["size"].as_u64().unwrap() as usize;
            let stored_size=entry["storedSize"].as_u64().map(|n|n as usize).unwrap_or(size);
            let children=self.list(&token,&format!("trashed = false and '{folder}' in parents and name = '{name}'")).await?;
            if children.len()!=1{return Err("Missing or duplicate snapshot file".into());}
            let raw=self.bytes(&token,children[0]["id"].as_str().unwrap(),stored_size).await?;
            if raw.len()!=stored_size{return Err("Incomplete cloud file".into());}
            let data=if entry["encoding"]=="gzip"{
                let mut out=Vec::new();flate2::read::GzDecoder::new(raw.as_slice()).take(size as u64+1).read_to_end(&mut out).map_err(|_|"Invalid compressed snapshot")?;out
            }else{raw};
            let checksum=digest(&data);
            // Old checksum-less snapshots are not eligible for verified recovery.
            if data.len()!=size||entry["sha256"].as_str()!=Some(checksum.as_str()){return Err("Snapshot checksum mismatch or missing checksum".into());}
            std::fs::write(stage.path().join(name),data).map_err(err)?;
            if let Some(obj)=entry.as_object_mut(){obj.remove("encoding");obj.remove("storedSize");}
        }
        std::fs::write(stage.path().join("manifest.json"),manifest.to_string()).map_err(err)?;
        // Destination is new and uses only app-generated names; never write to
        // original remote paths or modify the game's active save files.
        let dest=root.join(format!("Krysta-Recovery-{id}"));
        std::fs::create_dir(&dest).map_err(err)?;
        for entry in std::fs::read_dir(stage.path()).map_err(err)?{
            let entry=entry.map_err(err)?;
            let target=dest.join(entry.file_name());
            let mut out=std::fs::OpenOptions::new().write(true).create_new(true).open(target).map_err(err)?;
            std::io::copy(&mut std::fs::File::open(entry.path()).map_err(err)?,&mut out).map_err(err)?;
        }
        Ok(json!(true))
    }
    pub async fn disconnect(&self)->Result<Value>{
        let _guard=self.busy.try_lock().map_err(|_|"Another Google account operation is running")?;
        let stored=self.stored()?;
        if let Ok(pair)=client_pair(stored["clientId"].as_str().unwrap_or(""),stored["clientSecret"].as_str().unwrap_or("")){
            self.credentials.save(&pair.to_string())?;
        }else{self.credentials.clear()?;}
        Ok(Value::Null)
    }
}
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn manifest_rejects_malicious_blob_names(){
        let id="00000000-0000-4000-8000-000000000001";
        let base=json!({"id":id,"createdAt":"2026-01-01T00:00:00Z","files":[{"name":"0","original":"C:/game/save","size":1,"sha256":"a".repeat(64)}]});
        assert!(verify_manifest(&base,id).is_ok());
        let mut bad=base.clone();bad["files"][0]["name"]=json!("../other");assert!(verify_manifest(&bad,id).is_err());
        let mut bad=base;bad["files"][0]["encoding"]=json!("gzip");bad["files"][0]["storedSize"]=json!(100);assert!(verify_manifest(&bad,id).is_err());
    }
    #[test]fn desktop_credentials_and_callback_validate(){
        assert!(from_json(&json!({"web":{}})).is_err());
        assert!(from_json(&json!({"installed":{"client_id":"test.apps.googleusercontent.com","client_secret":"abc","token_uri":TOKEN}})).is_ok());
        assert!(callback("/callback?state=wrong&code=test","right").is_err());
        assert!(callback("/callback?state=right&state=wrong&code=test","right").is_err());
        assert_eq!(callback("/callback?state=right&code=abc%2Fdef","right").unwrap(),"abc/def");
        assert!(callback("/callback?state=right&error=access_denied","right").is_err());
    }
}

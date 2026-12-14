//! Local folder provider UI; all file operations run off the UI thread.
use gpui::{AnyElement,App,Context,IntoElement,ParentElement,Styled,div,px,prelude::*};
use hydra_cloud_save::{ctx::Ctx,krysta_folder as cloud,model::GameId};
use crate::{app::{self,tr},components::{button,ButtonTheme},theme::{self,hex},ui_thread};


fn backup_assets(ctx:&Ctx,id:&GameId)->Result<(),String>{
    if !cloud::media_enabled(&ctx.db){return Ok(());}
    let owner=crate::screenshots::service().and_then(|s|s.owner_id());
    let mut assets=Vec::new();
    for path in crate::screenshots::krysta_recording::files_for_game(&ctx.db,&id.shop,&id.object_id){
        assets.push(("recordings".into(),path));
    }
    for s in crate::screenshots::local_screenshots_for_game(&id.shop,&id.object_id){
        assets.push(("screenshots".into(),std::path::PathBuf::from(s.path)));
    }
    if let Ok(owner)=ctx.user_id(){
        let key=id.level_key();
        let db=&ctx.db;
        for (_,asset) in db.entries::<hydra_core::souvenir_worker::LocalAsset>(hydra_db::keys::LOCAL_SOUVENIR_ASSETS).unwrap_or_default(){
            if asset.owner_id==owner&&asset.game_key==key{
                let p=std::path::PathBuf::from(asset.screenshot_path);
                if p.is_file(){assets.push(("souvenirs".into(),p));}
            }
        }
        for (_,asset) in db.entries::<hydra_core::souvenir_worker::Pending>(hydra_db::keys::PENDING_GROUPED_ACHIEVEMENT_SOUVENIRS).unwrap_or_default(){
            if asset.owner_id==owner&&asset.game_key==key{
                let p=std::path::PathBuf::from(asset.screenshot_path);
                if p.is_file(){assets.push(("souvenirs".into(),p));}
            }
        }
    }
    let record=ctx.cloud_save_game(id).unwrap_or_default();
    for (kind,field) in [("cover","customCoverImageUrl"),("hero","customHeroImageUrl"),("logo","customLogoImageUrl"),("icon","customIconUrl")]{
        if let Some(path)=record.get(field).and_then(serde_json::Value::as_str).and_then(|s|s.strip_prefix("local:")){
            let p=std::path::PathBuf::from(path);
            if p.is_absolute()&&p.is_file(){assets.push((kind.into(),p));}
        }
    }
    let mut unlocked:Vec<_>=hydra_core::achievement_store::memory().unlocked(&id.shop,&id.object_id).iter().map(|a|a.to_json()).collect();
    unlocked.sort_by_key(|a|a.to_string());
    let mut metadata=serde_json::json!({"achievements":unlocked});
    if let Some(owner)=&owner{metadata["ownerId"]=serde_json::json!(owner);}
    // This installation already had local media; a later deletion must
    // not turn a historic backup into an automatic restore candidate.
    if !assets.is_empty(){cloud::mark_media_seen(&ctx.db,id)?;}
    cloud::backup_media(ctx,id,&assets,&metadata,&||super::games::any_running()
        ||crate::screenshots::service().and_then(|s|s.owner_id())!=owner)
}
/// Explicit, one-shot recovery into the native library. Account-bound
/// achievements and souvenirs remain exports, never synthetic unlocks.
fn recover_into_library(ctx:&Ctx,id:&GameId,manifest:&std::path::Path,owner:Option<String>)->Result<usize,String>{
    let service=crate::screenshots::service().ok_or("Screenshot service unavailable")?;
    let paused=||super::games::any_running()||service.owner_id()!=owner;
    let game=ctx.game(id).ok_or("Game missing")?;
    if game.get("isDeleted").and_then(serde_json::Value::as_bool)==Some(true){return Err("Game removed".into());}
    let title=game.get("title").and_then(serde_json::Value::as_str).unwrap_or("Game").to_owned();
    let items=cloud::recovery_items(ctx,id,manifest)?;
    // Manual recovery also consumes the one-time automatic opportunity.
    // Persist before any side effect so a partial recovery never loops.
    cloud::mark_media_seen(&ctx.db,id)?;
    let existing=service.store.list_including_deleted();
    let mut count=0usize;
    for item in &items{
        if paused(){return Err("Recovery paused".into());}
        let ext=std::path::Path::new(item.name()).extension().and_then(|s|s.to_str()).unwrap_or("").to_ascii_lowercase();
        match item.category(){
            "recordings"=>{
                if crate::screenshots::krysta_recording::recover_clip(ctx,id,&title,item,&paused)?{count+=1;}
            }
            "screenshots"=>{
                if !matches!(ext.as_str(),"jpeg"|"jpg"|"png"|"webp")||item.size()>32*1024*1024{continue;}
                let key=format!("krysta-{}",item.id);
                if existing.iter().any(|x|x.client_id==key||(x.matches_game(&id.shop,&id.object_id)&&
                    std::path::Path::new(&x.path).file_name().and_then(|n|n.to_str())==Some(item.name()))){continue;}
                let path=item.install(ctx,"RecoveredScreenshots",&ext,&paused)?;
                let (width,height)=image::image_dimensions(&path).map_err(|e|e.to_string())?;
                if width==0||height==0||width>16384||height>16384||paused(){return Err("Invalid screenshot or recovery paused".into());}
                let screenshot=hydra_core::screenshots::LocalScreenshot{
                    client_id:key,owner_id:owner.clone(),shop:id.shop.clone(),object_id:Some(id.object_id.clone()),
                    game_title:title.clone(),path:path.to_string_lossy().into_owned(),width,height,
                    captured_at:chrono::Utc::now().timestamp_millis(),state:"local".into(),
                    visibility:"PRIVATE".into(),..Default::default()
                };
                if service.store.put_if_absent(screenshot)?{count+=1;}
            }
            "cover"|"hero"|"logo"|"icon"=>{
                // Multiple distinct images of this type are ambiguous.
                if items.iter().filter(|i|i.category()==item.category()).count()!=1
                    ||!matches!(ext.as_str(),"jpeg"|"jpg"|"png"|"webp"|"gif"|"ico")||item.size()>20*1024*1024{continue;}
                let kind=if item.category()=="cover"{"grid"}else{item.category()};
                let (field,original)=hydra_core::artwork::manual_fields(kind);
                let present=|v:Option<&serde_json::Value>|v.is_some_and(|v|!v.is_null()&&v.as_str()!=Some(""));
                if present(game.get(field))||present(game.get(original))||
                    hydra_core::artwork::selected_id(&ctx.db,&id.shop,&id.object_id,kind).is_some(){continue;}
                let path=item.install(ctx,"RecoveredArtwork",&ext,&paused)?;
                let (w,h)=image::image_dimensions(&path).map_err(|e|e.to_string())?;
                if w==0||h==0||w>16384||h>16384||paused(){return Err("Invalid artwork or recovery paused".into());}
                let mut changed=false;
                hydra_core::library_actions::update_game_record(&ctx.db,&id.level_key(),|record|{
                    if !paused()&&!present(record.get(field))&&!present(record.get(original))&&
                        hydra_core::artwork::selected_id(&ctx.db,&id.shop,&id.object_id,kind).is_none(){
                        record.insert(field.into(),serde_json::json!(format!("local:{}",path.to_string_lossy())));
                        changed=true;
                    }
                }).map_err(|e|e.to_string())?;
                if changed{count+=1;}
            }
            _=>{}
        }
    }
    Ok(count)
}

/// Automatic recovery is per-game, explicitly enabled, and at most
/// once on this installation. It runs only in the idle queue worker.
fn auto_media_recover(ctx:&Ctx,id:&GameId)->Result<usize,String>{
    if !cloud::enabled(&ctx.db,id)||!cloud::media_enabled(&ctx.db)
        ||!cloud::auto_media(&ctx.db,id)||cloud::media_seen(&ctx.db,id){return Ok(0);}
    let Some(service)=crate::screenshots::service()else{return Err("Screenshot service unavailable".into());};
    let Some(owner)=service.owner_id()else{return Ok(0);};
    let game=ctx.game(id).ok_or("Game missing")?;
    if game.get("isDeleted").and_then(serde_json::Value::as_bool)==Some(true){return Ok(0);}
    let has_screenshots=service.store.list_including_deleted().iter().any(|s|s.matches_game(&id.shop,&id.object_id));
    let has_recordings=!crate::screenshots::krysta_recording::files_for_game(&ctx.db,&id.shop,&id.object_id).is_empty();
    let has_artwork=["customCoverImageUrl","customHeroImageUrl","customLogoImageUrl","customIconUrl"]
        .iter().any(|field|game.get(*field).is_some_and(|v|!v.is_null()&&v.as_str()!=Some("")));
    if has_screenshots||has_recordings||has_artwork{
        cloud::mark_media_seen(&ctx.db,id)?;
        return Ok(0);
    }
    if super::games::any_running(){return Err("Recovery paused".into());}
    let Some(manifest)=cloud::automatic_media_manifest(ctx,id,&owner)?else{return Ok(0);};
    if !cloud::auto_media(&ctx.db,id)||!cloud::enabled(&ctx.db,id)||!cloud::media_enabled(&ctx.db)
        ||service.owner_id().as_deref()!=Some(owner.as_str())||super::games::any_running(){return Ok(0);}
    recover_into_library(ctx,id,&manifest,Some(owner))
}

pub fn enqueue(ctx:&Ctx,id:&GameId){cloud::queue(&ctx.db,id);}
pub fn start_worker(){
    static START:std::sync::Once=std::sync::Once::new();
    START.call_once(||{
        std::thread::Builder::new().name("krysta-cloud-queue".into()).spawn(||{
            // The queue is noninteractive. Windows background mode lowers
            // this worker's CPU and I/O scheduling priority, not the game.
            #[cfg(windows)]
            unsafe {
                use windows_sys::Win32::System::Threading::{GetCurrentThread,SetThreadPriority,THREAD_MODE_BACKGROUND_BEGIN};
                let _=SetThreadPriority(GetCurrentThread(),THREAD_MODE_BACKGROUND_BEGIN);
            }
            loop{
                std::thread::sleep(std::time::Duration::from_secs(15));
                if super::games::any_running(){continue;}
                let Some(ctx)=hydra_cloud_save::ctx::try_ctx()else{continue;};
                if cloud::root(&ctx.db).is_none(){continue;}
                let now=chrono::Utc::now().timestamp_millis();
                let Some((key,p))=cloud::pending(&ctx.db).into_iter()
                    .filter(|(_,p)|p.due<=now).min_by_key(|(_,p)|p.due)else{continue;};
                let Some((shop,object))=key.split_once(':')else{cloud::finish_pending(&ctx.db,&key,&p);continue;};
                let id=GameId::new(shop,object);
                if !cloud::enabled(&ctx.db,&id){cloud::finish_pending(&ctx.db,&key,&p);continue;}
                if hydra_core::test_mode::block("Krysta queued backup"){continue;}
                let paused=||super::games::any_running();
                let pulled=cloud::transport::pull(&ctx,&id,std::time::Duration::from_secs(90),&paused);
                if let Err(e)=&pulled{log::warn!("Krysta remote pull pending: {e}");}
                // Media recovery is independent of whether the game has
                // detectable saves. Pull before backing up local media, so
                // an empty local manifest cannot create an artificial choice.
                let auto=cloud::media_enabled(&ctx.db)&&cloud::auto_media(&ctx.db,&id)&&!cloud::media_seen(&ctx.db,&id);
                let mut media_failed=false;
                if auto{
                    match cloud::transport::sync_media(&ctx,&id,&paused).and_then(|_|auto_media_recover(&ctx,&id)){
                        Ok(n) if n>0=>ui_thread::invoke(|cx|{crate::shell::reload_library(cx);}),
                        Ok(_)=>{},
                        Err(e)=>{log::warn!("Krysta automatic media recovery: {e}");media_failed=true;}
                    }
                }
                let result=cloud::backup(&ctx,&id,&paused);
                let (status,retry)=match result{
                    Ok("busy")=>("busy",true),
                    Ok(status)=>{
                        let media=backup_assets(&ctx,&id);
                        let pushed=if pulled.is_ok(){cloud::transport::push(&ctx,&id,&paused)}else{Err("Remote read incomplete".into())};
                        match pushed {
                            Ok(true)=>{
                                let remote_media=cloud::transport::sync_media(&ctx,&id,&paused);
                                if media_failed||media.is_err()||remote_media.is_err(){("remote-pending",true)}else{(if status=="conflict"{"conflict"}else{"uploaded"},false)}
                            },
                            Ok(false)=>if media_failed||media.is_err(){("error",true)}else{(status,false)},
                            Err(_)=>("remote-pending",true),
                        }
                    },
                    Err(e)=>{
                        log::warn!("Krysta queued backup: {e}");
                        let _=backup_assets(&ctx,&id);
                        let _=cloud::transport::sync_media(&ctx,&id,&paused);
                        ("error",true)
                    }
                };
                if cloud::complete_pending(&ctx.db,&id,&p,status,retry){
                    ui_thread::invoke(|cx|{crate::shell::reload_library(cx);});
                }
            }
        }).ok();
    });
}

pub fn before_launch(ctx:&Ctx,id:&GameId){
    if hydra_core::test_mode::block("Krysta folder recovery"){return;}
    let paused=|| super::games::any_running();
    // Do not restore an apparently unique cached version if a configured
    // remote could not be enumerated first.
    if cloud::transport::pull(ctx,id,std::time::Duration::from_secs(12),&paused).is_err(){
        sync(ctx,id);
        cloud::set_status(&ctx.db,id,"remote-pending");
        enqueue(ctx,id);
        return;
    }
    match cloud::restore_before_launch(ctx,id,&paused){
        Ok(true)=>{cloud::set_status(&ctx.db,id,"restored");return;}
        Ok(false)=>sync(ctx,id),
        Err(e)=>{log::warn!("Krysta restore: {e}");cloud::set_status(&ctx.db,id,"error");}
    }
}
pub fn sync(ctx:&Ctx,id:&GameId){
    if hydra_core::test_mode::block("Krysta folder backup"){return;}
    let paused=|| super::games::any_running();
    let result=cloud::backup(ctx,id,&paused);
    let status=match result{Ok(s)=>s,Err(e)=>{log::warn!("Krysta backup: {e}");"error"}};
    cloud::set_status(&ctx.db,id,status);
    if status=="busy"||status=="error"||cloud::media_enabled(&ctx.db)||cloud::transport::config(&ctx.db).is_some(){enqueue(ctx,id);}
    ui_thread::invoke(|cx|{crate::shell::reload_library(cx);});
}
pub fn settings_panel(cx:&mut Context<crate::pages::settings::SettingsPage>)->AnyElement{
    let db=app::db();
    let root=cloud::root(&db);
    let remote=cloud::transport::config(&db);
    div().flex().flex_col().gap(px(12.)).p(px(12.))
        .child(tr("settings.krysta_cloud"))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED)).child(tr("settings.krysta_cloud_folder_hint")))
        .child(root.as_ref().map(|p|p.to_string_lossy().into_owned()).unwrap_or_else(||tr("settings.krysta_cloud_none").to_string()))
        .child(button("krysta-cloud-root",ButtonTheme::Outline).disabled(remote.is_some()).label(tr("settings.krysta_cloud_choose")).on_click(cx.listener(|_,_,_,cx|{
            let db=app::db();
            let entity=cx.entity().downgrade();
            ui_thread::spawn_local(cx,move||{
                let Some(path)=super::file_dialog::FileDialog::new().pick_folder() else{return Ok(());};
                cloud::set_root(&db,Some(path))
            },move|r,cx|{
                if r.is_err(){crate::components::toast::error(tr("settings.krysta_cloud_error"),cx);}
                let _=entity.update(cx,|_,cx|cx.notify());
            });
        })))
        .child(button("krysta-cloud-clear",ButtonTheme::Outline).disabled(root.is_none()||remote.is_some()).label(tr("settings.krysta_cloud_clear")).on_click(cx.listener(|_,_,_,cx|{
            let db=app::db();let entity=cx.entity().downgrade();
            ui_thread::spawn_local(cx,move||cloud::set_root(&db,None),move|_,cx|{let _=entity.update(cx,|_,cx|cx.notify());});
        })))
        .child(remote_panel(cx,remote))
        .child(button("krysta-cloud-media",ButtonTheme::Outline).disabled(root.is_none())
            .label(tr(if cloud::media_enabled(&db){"settings.krysta_cloud_media_off"}else{"settings.krysta_cloud_media_on"}))
            .on_click(cx.listener(|_,_,_,cx|{
                let db=app::db();let entity=cx.entity().downgrade();
                ui_thread::spawn_local(cx,move||cloud::set_media(&db,!cloud::media_enabled(&db)),move|r,cx|{
                    if r.is_err(){crate::components::toast::error(tr("settings.krysta_cloud_error"),cx);}
                    let _=entity.update(cx,|_,cx|cx.notify());
                });
            })))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED)).child(tr("settings.krysta_cloud_note")))
        .into_any_element()
}
fn status_label(status:&str)->&'static str{
    match status{"uploaded"=>"settings.krysta_cloud_uploaded","remote-pending"=>"settings.krysta_cloud_remote_pending","restored"=>"settings.krysta_cloud_restored","saved"=>"settings.krysta_cloud_saved","unchanged"=>"settings.krysta_cloud_unchanged","conflict"=>"settings.krysta_cloud_conflict","error"=>"settings.krysta_cloud_error","busy"=>"settings.krysta_cloud_busy",_=>"settings.krysta_cloud_pending"}
}
pub fn game_controls(shop:&str,id:&str,cx:&mut Context<crate::game::GamePage>)->AnyElement{
    let db=app::db();let game=GameId::new(shop,id);
    if cloud::root(&db).is_none(){return div().into_any_element();}
    let settings=cloud::settings(&db,&game);
    let status=cloud::status(&db,&game);
    let toggle=game.clone();let manual=game.clone();let recover=game.clone();let now=game.clone();let recover_media=game.clone();let recover_library=game.clone();let migrate_legacy=game.clone();let migrate_media=game.clone();let migrate_metadata=game.clone();let auto_media_game=game.clone();
    div().flex().items_center().gap(px(4.))
        .child(button("krysta-cloud-toggle",ButtonTheme::Outline).small(true)
            .label(if settings.enabled{tr(status_label(&status))}else{tr("settings.krysta_cloud_auto")})
            .on_click(cx.listener(move|_,_,_,cx|{
                let db=app::db();let id=toggle.clone();let entity=cx.entity().downgrade();
                ui_thread::spawn_local(cx,move||{let mut s=cloud::settings(&db,&id);s.enabled=!s.enabled;cloud::set_settings(&db,&id,s)},move|r,cx|{
                    if r.is_err(){crate::components::toast::error(tr("settings.krysta_cloud_error"),cx);}
                    let _=entity.update(cx,|_,cx|cx.notify());
                });
            })))
        .child(button("krysta-cloud-sync-now",ButtonTheme::Outline).small(true).disabled(!settings.enabled)
            .label(tr("settings.krysta_cloud_sync_now")).on_click(cx.listener(move|_,_,_,cx|{
                if let Some(ctx)=hydra_cloud_save::ctx::try_ctx(){enqueue(&ctx,&now);cloud::set_status(&ctx.db,&now,"pending");}
                cx.notify();
            })))
        .child(button("krysta-cloud-manual",ButtonTheme::Outline).small(true).glyph("folder",16.).on_click(cx.listener(move|_,_,_,cx|{
            let db=app::db();let id=manual.clone();let entity=cx.entity().downgrade();
            ui_thread::spawn_local(cx,move||{
                let Some(path)=super::file_dialog::FileDialog::new().pick_folder()else{return Ok(());};
                cloud::set_settings(&db,&id,cloud::Settings{enabled:true,manual:Some(path)})
            },move|r,cx|{
                if r.is_err(){crate::components::toast::error(tr("settings.krysta_cloud_error"),cx);}
                let _=entity.update(cx,|_,cx|cx.notify());
            });
        })))
        .child(button("krysta-cloud-recover",ButtonTheme::Outline).small(true).glyph("download",14.).on_click(cx.listener(move|_,_,_,cx|{
            let id=recover.clone();let entity=cx.entity().downgrade();
            let Some(ctx)=hydra_cloud_save::ctx::try_ctx()else{return;};
            ui_thread::spawn_local(cx,move||{
                let mut dialog=super::file_dialog::FileDialog::new().add_filter("JSON",&["json"]);
                if let Some(dir)=cloud::snapshot_directory(&ctx.db,&id){dialog=dialog.set_directory(dir);}
                let Some(manifest)=dialog.pick_file()else{return Ok(false);};
                let Some(target)=super::file_dialog::FileDialog::new().pick_folder()else{return Ok(false);};
                cloud::export_snapshot(&ctx,&id,&manifest,&target,&||super::games::any_running()).map(|_|true)
            },move|r,cx|{
                match r{Ok(true)=>crate::components::toast::success(tr("settings.krysta_cloud_recovery_done"),cx),Ok(false)=>{},Err(_)=>crate::components::toast::error(tr("settings.krysta_cloud_error"),cx)}
                let _=entity.update(cx,|_,cx|cx.notify());
            });
        })))
        .child(button("krysta-cloud-recover-media",ButtonTheme::Outline).small(true)
            .label(tr("settings.krysta_cloud_recover_media")).on_click(cx.listener(move|_,_,_,cx|{
                let id=recover_media.clone();let entity=cx.entity().downgrade();
                let Some(ctx)=hydra_cloud_save::ctx::try_ctx()else{return;};
                ui_thread::spawn_local(cx,move||{
                    let dir=cloud::media_directory(&ctx.db,&id).ok_or("No media backup".to_owned())?;
                    let Some(manifest)=super::file_dialog::FileDialog::new().set_directory(dir.join("manifests")).add_filter("JSON",&["json"]).pick_file()else{return Ok(false);};
                    let Some(target)=super::file_dialog::FileDialog::new().pick_folder()else{return Ok(false);};
                    cloud::export_media(&ctx,&id,&manifest,&target,&||super::games::any_running()).map(|_|true)
                },move|r,cx|{
                    match r{Ok(true)=>crate::components::toast::success(tr("settings.krysta_cloud_recovery_done"),cx),Ok(false)=>{},Err(_)=>crate::components::toast::error(tr("settings.krysta_cloud_error"),cx)}
                    let _=entity.update(cx,|_,cx|cx.notify());
                });
            })))
        .child(button("krysta-cloud-restore-library",ButtonTheme::Outline).small(true)
            .disabled(!settings.enabled||!cloud::media_enabled(&db))
            .label(tr("settings.krysta_cloud_restore_library")).on_click(cx.listener(move|_,_,_,cx|{
                let id=recover_library.clone();let entity=cx.entity().downgrade();
                let Some(ctx)=hydra_cloud_save::ctx::try_ctx()else{return;};
                let Some(service)=crate::screenshots::service()else{return;};
                let owner=service.owner_id();
                ui_thread::spawn_local(cx,move||{
                    if hydra_core::test_mode::block("Krysta restore media to library"){return Ok(None);}
                    let paused=||super::games::any_running()||service.owner_id()!=owner;
                    cloud::transport::sync_media(&ctx,&id,&paused)?;
                    let manifests=cloud::recovery_manifests(&ctx.db,&id)?;
                    let manifest=match manifests.as_slice(){
                        []=>return Err("No media backup".into()),
                        [only]=>only.clone(),
                        _=>{
                            let dir=cloud::media_directory(&ctx.db,&id).ok_or("No media backup")?;
                            let Some(path)=super::file_dialog::FileDialog::new().set_directory(dir.join("manifests")).add_filter("JSON",&["json"]).pick_file()else{return Ok(None);};
                            path
                        }
                    };
                    recover_into_library(&ctx,&id,&manifest,owner).map(Some)
                },move|r:Result<Option<usize>,String>,cx|{
                    match r{
                        Ok(Some(n))=>{log::info!("Krysta restored {n} media records");crate::shell::reload_library(cx);crate::components::toast::success(tr("settings.krysta_cloud_recovery_done"),cx);}
                        Ok(None)=>{},
                        Err(e)=>{log::warn!("Krysta library media recovery: {e}");crate::components::toast::error(tr("settings.krysta_cloud_error"),cx);}
                    }
                    let _=entity.update(cx,|_,cx|cx.notify());
                });
            })))
        .child(button("krysta-cloud-migrate-legacy",ButtonTheme::Outline).small(true)
            .disabled(!settings.enabled)
            .label(tr("settings.krysta_cloud_migrate_legacy")).on_click(cx.listener(move|_,_,_,cx|{
                let id=migrate_legacy.clone();let entity=cx.entity().downgrade();
                let Some(ctx)=hydra_cloud_save::ctx::try_ctx()else{return;};
                ui_thread::spawn_local(cx,move||{
                    if hydra_core::test_mode::block("Krysta legacy migration"){return Ok(None);}
                    let Some(manifest)=super::file_dialog::FileDialog::new().add_filter("JSON",&["json"]).pick_file()else{return Ok(None);};
                    let imported=cloud::import_legacy_snapshot(&ctx,&id,&manifest,&||super::games::any_running())?;
                    // Import itself is local-only; normal sync remains explicit.
                    Ok(Some(imported))
                },move|r:Result<Option<bool>,String>,cx|{
                    match r{
                        Ok(Some(_))=>{crate::shell::reload_library(cx);crate::components::toast::success(tr("settings.krysta_cloud_legacy_done"),cx);}
                        Ok(None)=>{},
                        Err(e)=>{log::warn!("Krysta legacy migration: {e}");crate::components::toast::error(tr("settings.krysta_cloud_error"),cx);}
                    }
                    let _=entity.update(cx,|_,cx|cx.notify());
                });
            })))
        .child(button("krysta-cloud-migrate-media",ButtonTheme::Outline).small(true)
            .disabled(!settings.enabled||!cloud::media_enabled(&db))
            .label(tr("settings.krysta_cloud_migrate_media")).on_click(cx.listener(move|_,_,_,cx|{
                let id=migrate_media.clone();let entity=cx.entity().downgrade();
                let Some(ctx)=hydra_cloud_save::ctx::try_ctx()else{return;};
                crate::components::modal::confirm(crate::components::modal::Confirm::new(
                    tr("settings.krysta_cloud_migrate_media"),tr("settings.krysta_cloud_migrate_media_confirm"),
                    tr("settings.krysta_cloud_migrate_media"),tr("settings.krysta_cloud_cancel"),false,
                    move|_,cx|{
                        ui_thread::spawn_local(cx,move||{
                            if hydra_core::test_mode::block("Krysta legacy media migration"){return Ok(None);}
                            let Some(folder)=super::file_dialog::FileDialog::new().pick_folder()else{return Ok(None);};
                            cloud::import_legacy_media(&ctx,&id,&folder,&||super::games::any_running()).map(Some)
                        },move|r:Result<Option<usize>,String>,cx|{
                            match r{
                                Ok(Some(n))=>{log::info!("Krysta imported {n} legacy media files");crate::components::toast::success(tr("settings.krysta_cloud_legacy_done"),cx);}
                                Ok(None)=>{},
                                Err(e)=>{log::warn!("Krysta legacy media: {e}");crate::components::toast::error(tr("settings.krysta_cloud_error"),cx);}
                            }
                            let _=entity.update(cx,|_,cx|cx.notify());
                        });
                    }),cx);
            })))
        .child(button("krysta-cloud-migrate-metadata",ButtonTheme::Outline).small(true)
            .disabled(!settings.enabled||!cloud::media_enabled(&db))
            .label(tr("settings.krysta_cloud_migrate_metadata")).on_click(cx.listener(move|_,_,_,cx|{
                let id=migrate_metadata.clone();let entity=cx.entity().downgrade();
                let Some(ctx)=hydra_cloud_save::ctx::try_ctx()else{return;};
                ui_thread::spawn_local(cx,move||{
                    if hydra_core::test_mode::block("Krysta legacy metadata migration"){return Ok(false);}
                    let Some(path)=super::file_dialog::FileDialog::new().add_filter("JSON",&["json"]).pick_file()else{return Ok(false);};
                    let fields=cloud::import_legacy_metadata(&ctx,&id,&path,&||super::games::any_running())?;
                    if super::games::any_running(){return Err("Migration paused".into());}
                    hydra_core::library_actions::update_game_record(&ctx.db,&id.level_key(),|record|{
                        if let Some(fields)=fields.as_object(){
                            for (key,value) in fields{
                                if record.get(key).is_none_or(serde_json::Value::is_null){record.insert(key.clone(),value.clone());}
                            }
                        }
                    }).map_err(|e|e.to_string())?;
                    Ok(true)
                },move|r:Result<bool,String>,cx|{
                    match r{
                        Ok(true)=>{crate::shell::reload_library(cx);crate::components::toast::success(tr("settings.krysta_cloud_metadata_done"),cx);}
                        Ok(false)=>{},
                        Err(e)=>{log::warn!("Krysta legacy metadata: {e}");crate::components::toast::error(tr("settings.krysta_cloud_error"),cx);}
                    }
                    let _=entity.update(cx,|_,cx|cx.notify());
                });
            })))
        .child(button("krysta-cloud-auto-media",ButtonTheme::Outline).small(true)
            .disabled(!settings.enabled||!cloud::media_enabled(&db)||cloud::media_seen(&db,&game))
            .label(tr(if cloud::media_seen(&db,&game){"settings.krysta_cloud_auto_media_seen"}else if cloud::auto_media(&db,&game){"settings.krysta_cloud_auto_media_off"}else{"settings.krysta_cloud_auto_media_on"}))
            .on_click(cx.listener(move|_,_,_,cx|{
                let id=auto_media_game.clone();let entity=cx.entity().downgrade();
                let Some(ctx)=hydra_cloud_save::ctx::try_ctx()else{return;};
                if cloud::auto_media(&ctx.db,&id){
                    let _=cloud::set_auto_media(&ctx.db,&id,false);cx.notify();return;
                }
                crate::components::modal::confirm(crate::components::modal::Confirm::new(
                    tr("settings.krysta_cloud_auto_media_on"),tr("settings.krysta_cloud_auto_media_hint"),
                    tr("settings.krysta_cloud_auto_media_on"),tr("settings.krysta_cloud_cancel"),false,
                    move|_,cx|{
                        ui_thread::spawn_local(cx,move||{
                            cloud::set_auto_media(&ctx.db,&id,true)?;
                            enqueue(&ctx,&id);Ok::<(),String>(())
                        },move|r,cx|{
                            if r.is_err(){crate::components::toast::error(tr("settings.krysta_cloud_error"),cx);}
                            let _=entity.update(cx,|_,cx|cx.notify());
                        });
                    }),cx);
            })))
        .child(button("krysta-cloud-auto-path",ButtonTheme::Outline).small(true).disabled(settings.manual.is_none()).glyph("x-16",14.).on_click(cx.listener(move|_,_,_,cx|{
            let db=app::db();let id=game.clone();let entity=cx.entity().downgrade();
            ui_thread::spawn_local(cx,move||{let mut s=cloud::settings(&db,&id);s.manual=None;cloud::set_settings(&db,&id,s)},move|_,cx|{let _=entity.update(cx,|_,cx|cx.notify());});
        })))
        .into_any_element()
}

fn remote_panel(cx:&mut Context<crate::pages::settings::SettingsPage>,remote:Option<cloud::transport::Config>)->AnyElement{
    let connected=remote.is_some();
    let mut panel=div().flex().flex_col().gap(px(8.))
        .child(tr("settings.krysta_cloud_remote"))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED)).child(tr("settings.krysta_cloud_remote_hint")));
    if let Some(remote)=remote{
        panel=panel.child(if remote.provider=="google"{"Google Drive"}else{"Synology WebDAV"});
    }
    for (provider,label,id) in [("google","Google Drive","krysta-cloud-google"),("synology","Synology WebDAV","krysta-cloud-synology")]{
        panel=panel.child(button(id,ButtonTheme::Outline).disabled(connected).label(label).on_click(cx.listener(move|_,_,_,cx|{
            let Some(ctx)=hydra_cloud_save::ctx::try_ctx()else{return;};
            let entity=cx.entity().downgrade();
            crate::components::modal::confirm(crate::components::modal::Confirm::new(
                tr("settings.krysta_cloud_remote"),
                tr(if provider=="google"{"settings.krysta_cloud_google_confirm"}else{"settings.krysta_cloud_synology_confirm"}),
                tr("settings.krysta_cloud_connect"),tr("settings.krysta_cloud_cancel"),false,
                move|_,cx|{
                    ui_thread::spawn_local(cx,move||{
                        cloud::transport::connect_bundled(&ctx,provider,&||super::games::any_running())
                    },move|r,cx|{
                        if r.is_err(){crate::components::toast::error(tr("settings.krysta_cloud_remote_error"),cx);}
                        let _=entity.update(cx,|_,cx|cx.notify());
                    });
                }),cx);
        })));
    }
    panel.child(button("krysta-cloud-remote-disconnect",ButtonTheme::Outline).disabled(!connected)
        .label(tr("settings.krysta_cloud_clear")).on_click(cx.listener(|_,_,_,cx|{
            let db=app::db();let entity=cx.entity().downgrade();
            ui_thread::spawn_local(cx,move||cloud::transport::disconnect(&db),move|r,cx|{
                if r.is_err(){crate::components::toast::error(tr("settings.krysta_cloud_remote_error"),cx);}
                let _=entity.update(cx,|_,cx|cx.notify());
            });
        }))).into_any_element()
}

//! Local folder provider UI; all file operations run off the UI thread.
use gpui::{AnyElement,App,Context,IntoElement,ParentElement,Styled,div,px,prelude::*};
use hydra_cloud_save::{ctx::Ctx,krysta_folder as cloud,model::GameId};
use crate::{app::{self,tr},components::{button,ButtonTheme},theme::{self,hex},ui_thread};

pub fn before_launch(ctx:&Ctx,id:&GameId){
    if hydra_core::test_mode::block("Krysta folder recovery"){return;}
    let paused=|| !super::games::running_keys().is_empty();
    match cloud::restore_before_launch(ctx,id,&paused){
        Ok(true)=>{cloud::set_status(&ctx.db,id,"restored");return;}
        Ok(false)=>sync(ctx,id),
        Err(e)=>{log::warn!("Krysta restore: {e}");cloud::set_status(&ctx.db,id,"error");}
    }
}
pub fn sync(ctx:&Ctx,id:&GameId){
    if hydra_core::test_mode::block("Krysta folder backup"){return;}
    let paused=|| !super::games::running_keys().is_empty();
    let result=cloud::backup(ctx,id,&paused);
    let status=match result{Ok(s)=>s,Err(e)=>{log::warn!("Krysta backup: {e}");"error"}};
    cloud::set_status(&ctx.db,id,status);
    ui_thread::invoke(|cx|{crate::shell::reload_library(cx);});
}
pub fn settings_panel(cx:&mut Context<crate::pages::settings::SettingsPage>)->AnyElement{
    let db=app::db();
    let root=cloud::root(&db);
    div().flex().flex_col().gap(px(12.)).p(px(12.))
        .child(tr("settings.krysta_cloud"))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED)).child(tr("settings.krysta_cloud_folder_hint")))
        .child(root.as_ref().map(|p|p.to_string_lossy().into_owned()).unwrap_or_else(||tr("settings.krysta_cloud_none").to_string()))
        .child(button("krysta-cloud-root",ButtonTheme::Outline).label(tr("settings.krysta_cloud_choose")).on_click(cx.listener(|_,_,_,cx|{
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
        .child(button("krysta-cloud-clear",ButtonTheme::Outline).disabled(root.is_none()).label(tr("settings.krysta_cloud_clear")).on_click(cx.listener(|_,_,_,cx|{
            let db=app::db();let entity=cx.entity().downgrade();
            ui_thread::spawn_local(cx,move||cloud::set_root(&db,None),move|_,cx|{let _=entity.update(cx,|_,cx|cx.notify());});
        })))
        .child(div().text_size(px(theme::SMALL_SIZE)).text_color(hex(theme::MUTED)).child(tr("settings.krysta_cloud_note")))
        .into_any_element()
}
fn status_label(status:&str)->&'static str{
    match status{"restored"=>"settings.krysta_cloud_restored","saved"=>"settings.krysta_cloud_saved","unchanged"=>"settings.krysta_cloud_unchanged","conflict"=>"settings.krysta_cloud_conflict","error"=>"settings.krysta_cloud_error","busy"=>"settings.krysta_cloud_busy",_=>"settings.krysta_cloud_pending"}
}
pub fn game_controls(shop:&str,id:&str,cx:&mut Context<crate::game::GamePage>)->AnyElement{
    let db=app::db();let game=GameId::new(shop,id);
    if cloud::root(&db).is_none(){return div().into_any_element();}
    let settings=cloud::settings(&db,&game);
    let status=cloud::status(&db,&game);
    let toggle=game.clone();let manual=game.clone();let recover=game.clone();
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
                cloud::export_snapshot(&ctx,&id,&manifest,&target,&||!super::games::running_keys().is_empty()).map(|_|true)
            },move|r,cx|{
                match r{Ok(true)=>crate::components::toast::success(tr("settings.krysta_cloud_recovery_done"),cx),Ok(false)=>{},Err(_)=>crate::components::toast::error(tr("settings.krysta_cloud_error"),cx)}
                let _=entity.update(cx,|_,cx|cx.notify());
            });
        })))
        .child(button("krysta-cloud-auto-path",ButtonTheme::Outline).small(true).disabled(settings.manual.is_none()).glyph("x-16",14.).on_click(cx.listener(move|_,_,_,cx|{
            let db=app::db();let id=game.clone();let entity=cx.entity().downgrade();
            ui_thread::spawn_local(cx,move||{let mut s=cloud::settings(&db,&id);s.manual=None;cloud::set_settings(&db,&id,s)},move|_,cx|{let _=entity.update(cx,|_,cx|cx.notify());});
        })))
        .into_any_element()
}

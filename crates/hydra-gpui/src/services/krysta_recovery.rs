//! Offer to restore the previous Krysta library without overwriting native entries.
use crate::app::{self, tr};
use crate::components::{modal::{self, Confirm}, toast};
use crate::{shell, ui_thread};

pub fn offer(cx: &mut gpui::App) {
    let Some(source) = hydra_db::paths::electron_user_data() else { return };
    let db = app::db();
    if !source.join("hydra-db").join("CURRENT").is_file()
        || db.get::<bool>("krysta-library-recovered") == Some(true)
    {
        return;
    }
    modal::confirm(Confirm::new(
        tr("krysta_auth.recover_title"),
        tr("krysta_auth.recover_description"),
        tr("krysta_auth.recover"),
        tr("krysta_auth.later"),
        false,
        move |_, _| {
            ui_thread::spawn("krysta-library-recovery", move || {
                let result = hydra_db::import::recover_library(&db, &source);
                if result.is_ok() {
                    let _ = db.put("krysta-library-recovered", &true);
                }
                result
            }, |result, cx| {
                match result {
                    Ok(_) => {
                        shell::reload_library(cx);
                        toast::success(tr("krysta_auth.recovered"), cx);
                    }
                    Err(err) => {
                        log::warn!("Krysta library recovery failed: {err}");
                        toast::error(tr("krysta_auth.failed"), cx);
                    }
                }
            });
        },
    ), cx);
}

use gpui::{
    Context, FontWeight, IntoElement, ParentElement, StatefulInteractiveElement, Styled, div,
    prelude::*, px,
};
use hydra_cloud_save::{ctx, krysta_backup, model::GameId};

use super::GamePage;
use crate::theme::{self, hex, white};

impl GamePage {
    fn create_krysta_backup(&mut self, cx: &mut Context<Self>) {
        if self.local_backup_busy {
            return;
        }
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        self.local_backup_busy = true;
        self.local_backup_result = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let result = ctx::try_ctx()
                .ok_or_else(|| "Cloud save service unavailable".to_string())
                .and_then(|ctx| krysta_backup::create(&ctx, &game))
                .map(|path| path.display().to_string());
            let _ = tx.send(result);
        });
        cx.spawn(async move |page, cx| {
            let result = rx.await.unwrap_or_else(|_| Err("Backup failed".into()));
            let _ = page.update(cx, |page, cx| {
                page.local_backup_busy = false;
                page.local_backup_result = Some(result);
                cx.notify();
            });
        })
        .detach();
    }

    fn load_krysta_backups(&mut self, cx: &mut Context<Self>) {
        if self.local_backup_busy {
            return;
        }
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        self.local_backup_busy = true;
        self.local_backup_confirm = None;
        self.local_backup_result = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let result = ctx::try_ctx()
                .ok_or_else(|| "Cloud save service unavailable".to_string())
                .and_then(|ctx| krysta_backup::list(&ctx, &game));
            let _ = tx.send(result);
        });
        cx.spawn(async move |page, cx| {
            let result = rx
                .await
                .unwrap_or_else(|_| Err("Backup listing failed".into()));
            let _ = page.update(cx, |page, cx| {
                page.local_backup_busy = false;
                match result {
                    Ok(list) => page.local_backup_list = Some(list),
                    Err(error) => page.local_backup_result = Some(Err(error)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn restore_krysta_backup(&mut self, id: String, cx: &mut Context<Self>) {
        if self.local_backup_busy {
            return;
        }
        if self.local_backup_confirm.as_ref() != Some(&id) {
            self.local_backup_confirm = Some(id);
            cx.notify();
            return;
        }
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        self.local_backup_busy = true;
        self.local_backup_confirm = None;
        self.local_backup_result = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let result = ctx::try_ctx()
                .ok_or_else(|| "Cloud save service unavailable".to_string())
                .and_then(|ctx| krysta_backup::restore(&ctx, &game, &id))
                .map(|path| path.display().to_string());
            let _ = tx.send(result);
        });
        cx.spawn(async move |page, cx| {
            let result = rx.await.unwrap_or_else(|_| Err("Restore failed".into()));
            let _ = page.update(cx, |page, cx| {
                page.local_backup_busy = false;
                page.local_backup_list = None;
                page.local_backup_result = Some(result);
                cx.notify();
            });
        })
        .detach();
    }

    fn webdav_transfer(&mut self, upload: Option<String>, cx: &mut Context<Self>) {
        if self.local_backup_busy {
            return;
        }
        let endpoint = self.webdav_endpoint.read(cx).as_str().to_string();
        let user = self.webdav_user.read(cx).as_str().to_string();
        let password = self.webdav_password.read(cx).as_str().to_string();
        let id = upload
            .clone()
            .unwrap_or_else(|| self.webdav_id.read(cx).as_str().trim().to_string());
        if endpoint.trim().is_empty()
            || user.trim().is_empty()
            || password.is_empty()
            || id.is_empty()
        {
            self.webdav_result = Some(Err(
                "Uzupełnij adres, konto, hasło i identyfikator kopii.".into()
            ));
            cx.notify();
            return;
        }
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        self.local_backup_busy = true;
        self.webdav_result = None;
        self.local_backup_confirm = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let result = ctx::try_ctx()
                .ok_or_else(|| "Cloud save service unavailable".to_string())
                .and_then(|ctx| {
                    if upload.is_some() {
                        krysta_backup::webdav::upload(&ctx, &game, &id, &endpoint, &user, &password)
                    } else {
                        krysta_backup::webdav::download(
                            &ctx, &game, &id, &endpoint, &user, &password,
                        )
                    }
                });
            let _ = tx.send(result);
        });
        cx.spawn(async move |page, cx| {
            let result = rx
                .await
                .unwrap_or_else(|_| Err("WebDAV transfer failed".into()));
            let _ = page.update(cx, |page, cx| {
                page.local_backup_busy = false;
                page.webdav_result = Some(result.map(|_| "WebDAV ✓".into()));
                page.local_backup_list = None;
                cx.notify();
            });
        })
        .detach();
    }

    fn toggle_webdav(&mut self, cx: &mut Context<Self>) {
        if self.local_backup_busy {
            return;
        }
        self.webdav_open = !self.webdav_open;
        if !self.webdav_open {
            self.webdav_password
                .update(cx, |field, cx| field.emplace("", cx));
            self.webdav_result = None;
        }
        cx.notify();
    }

    pub(super) fn render_krysta_backup(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let mut panel = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(16.))
            .rounded(px(8.))
            .bg(hex(theme::BACKGROUND))
            .border_1()
            .border_color(white(0.08))
            .child(
                div()
                    .text_size(px(20.))
                    .font_weight(FontWeight::BOLD)
                    .child(self.tr("krysta_backup.title")),
            )
            .child(
                div()
                    .text_size(px(13.))
                    .child(self.tr("krysta_backup.note")),
            )
            .child(
                div()
                    .id("krysta-local-backup")
                    .cursor_pointer()
                    .py(px(6.))
                    .text_color(hex(theme::BODY))
                    .on_click(cx.listener(|page, _, _, cx| page.create_krysta_backup(cx)))
                    .child(if self.local_backup_busy {
                        self.tr("krysta_backup.busy")
                    } else {
                        self.tr("krysta_backup.create")
                    }),
            );
        panel = panel.child(
            div()
                .id("krysta-list-backups")
                .cursor_pointer()
                .py(px(6.))
                .on_click(cx.listener(|page, _, _, cx| page.load_krysta_backups(cx)))
                .child(self.tr("krysta_backup.list")),
        );
        panel = panel.child(
            div()
                .id("krysta-webdav-toggle")
                .cursor_pointer()
                .py(px(6.))
                .on_click(cx.listener(|page, _, _, cx| page.toggle_webdav(cx)))
                .child(self.tr("krysta_backup.webdav")),
        );
        if self.webdav_open {
            use crate::components::text_field::{FieldTheme, masked_field, text_field};
            let len = self.webdav_password.read(cx).as_str().chars().count();
            panel = panel
                .child(div().child(self.tr("krysta_backup.webdav_note")))
                .child(text_field(
                    "webdav-endpoint",
                    &self.webdav_endpoint,
                    "https://nas:5006/backup/",
                    FieldTheme::Dark,
                ))
                .child(text_field(
                    "webdav-user",
                    &self.webdav_user,
                    self.tr("krysta_backup.webdav_user"),
                    FieldTheme::Dark,
                ))
                .child(masked_field(
                    "webdav-password",
                    &self.webdav_password,
                    len,
                    self.tr("krysta_backup.webdav_password"),
                    FieldTheme::Dark,
                ))
                .child(text_field(
                    "webdav-id",
                    &self.webdav_id,
                    "UUID",
                    FieldTheme::Dark,
                ))
                .child(
                    div()
                        .id("webdav-download")
                        .cursor_pointer()
                        .py(px(6.))
                        .on_click(cx.listener(|page, _, _, cx| page.webdav_transfer(None, cx)))
                        .child(self.tr("krysta_backup.webdav_download")),
                );
            if let Some(result) = &self.webdav_result {
                panel = panel.child(div().child(match result {
                    Ok(message) => message.clone(),
                    Err(error) => format!("{} {error}", self.tr("krysta_backup.failed")),
                }));
            }
        }
        if let Some(backups) = &self.local_backup_list {
            if backups.is_empty() {
                panel = panel.child(div().child(self.tr("krysta_backup.empty")));
            }
            for backup in backups {
                if self.webdav_open {
                    let upload_id = backup.id.clone();
                    panel = panel.child(
                        div()
                            .id(gpui::SharedString::from(format!(
                                "webdav-upload-{upload_id}"
                            )))
                            .cursor_pointer()
                            .py(px(6.))
                            .on_click(cx.listener(move |page, _, _, cx| {
                                page.webdav_transfer(Some(upload_id.clone()), cx)
                            }))
                            .child(format!(
                                "{} {} · {}",
                                self.tr("krysta_backup.webdav_upload"),
                                backup.created_at,
                                backup.id
                            )),
                    );
                }
                let id = backup.id.clone();
                let confirming = self.local_backup_confirm.as_ref() == Some(&id);
                panel = panel.child(
                    div()
                        .id(gpui::SharedString::from(format!("krysta-restore-{id}")))
                        .cursor_pointer()
                        .py(px(6.))
                        .on_click(cx.listener(move |page, _, _, cx| {
                            page.restore_krysta_backup(id.clone(), cx)
                        }))
                        .child(format!(
                            "{} · {} · {}",
                            backup.created_at,
                            backup.files,
                            self.tr(if confirming {
                                "krysta_backup.confirm"
                            } else {
                                "krysta_backup.restore"
                            })
                        )),
                );
            }
            if self.local_backup_confirm.is_some() {
                panel = panel.child(div().child(self.tr("krysta_backup.restore_note")));
            }
        }
        if let Some(result) = &self.local_backup_result {
            panel = panel.child(div().text_size(px(13.)).child(match result {
                Ok(path) => format!("{} {path}", self.tr("krysta_backup.saved")),
                Err(error) => format!("{} {error}", self.tr("krysta_backup.failed")),
            }));
        }
        panel
    }
}

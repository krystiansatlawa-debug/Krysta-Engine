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

    fn toggle_google(&mut self, cx: &mut Context<Self>) {
        if self.local_backup_busy {
            return;
        }
        self.google_open = !self.google_open;
        if !self.google_open {
            self.google_token = None;
            self.google_result = None;
        }
        cx.notify();
    }

    fn connect_google(&mut self, cx: &mut Context<Self>) {
        if self.local_backup_busy {
            return;
        }
        let path = self.google_config.read(cx).as_str().to_string();
        let attempt = match krysta_backup::google::start(&path) {
            Ok(attempt) => attempt,
            Err(error) => {
                self.google_result = Some(Err(error));
                cx.notify();
                return;
            }
        };
        crate::services::checkout::open_external(&attempt.url);
        self.local_backup_busy = true;
        self.google_result = None;
        self.google_token = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let _ = tx.send(krysta_backup::google::finish(attempt));
        });
        cx.spawn(async move |page, cx| {
            let result = rx.await.unwrap_or_else(|_| Err("OAuth failed".into()));
            let _ = page.update(cx, |page, cx| {
                page.local_backup_busy = false;
                match result {
                    Ok(token) => {
                        page.google_token = Some(std::sync::Arc::new(std::sync::Mutex::new(token)));
                        page.google_result =
                            Some(Ok(page.tr("krysta_backup.google_connected").to_string()));
                    }
                    Err(error) => page.google_result = Some(Err(error)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn google_locations_action(&mut self, add: bool, remove: Option<String>, cx: &mut Context<Self>) {
        if self.local_backup_busy { return; }
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        let path = self.google_save_path.read(cx).as_str().trim().to_owned();
        self.local_backup_busy = true;
        self.google_result = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let result = (|| {
                let ctx = ctx::try_ctx().ok_or("Cloud save service unavailable".to_owned())?;
                if add { krysta_backup::add_custom_location(&ctx, &game, &path)?; }
                if let Some(raw) = remove { krysta_backup::remove_custom_location(&ctx, &game, &raw)?; }
                krysta_backup::custom_locations(&ctx, &game)
            })();
            let _ = tx.send(result);
        });
        cx.spawn(async move |page, cx| {
            let result = rx.await.unwrap_or_else(|_| Err("Save locations unavailable".into()));
            let _ = page.update(cx, |page, cx| {
                page.local_backup_busy = false;
                match result {
                    Ok(locations) => page.google_locations = Some(locations),
                    Err(error) => page.google_result = Some(Err(error)),
                }
                cx.notify();
            });
        }).detach();
    }

    pub(super) fn render_google_compact(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        use crate::components::{ButtonTheme, button};
        use crate::components::text_field::{FieldTheme, text_field};
        let pl = crate::app::i18n().language().starts_with("pl");
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        let enabled = crate::services::krysta_auto_backup::enabled(&game);
        let connected = crate::services::krysta_auto_backup::has_destination(&game);
        let weak = cx.entity().downgrade();
        let mut body = div().id("krysta-google-sync-body").max_h(px(580.)).overflow_y_scroll().flex().flex_col().gap(px(12.))
            .child(div().p(px(12.)).rounded(px(8.)).bg(hex(theme::DARK_BACKGROUND)).flex().items_center().justify_between()
                .child(div().flex().flex_col().gap(px(4.))
                    .child(div().font_weight(FontWeight::BOLD).child(if enabled {
                        if pl { "Automatyczna synchronizacja włączona" } else { "Automatic sync enabled" }
                    } else if pl { "Automatyczna synchronizacja wyłączona" } else { "Automatic sync disabled" }))
                    .child(div().text_size(px(12.)).child(if pl { "Kopia zapisów po zamknięciu gry." } else { "Back up saves after the game closes." })))
                .child(crate::cloud_save::panel::switch_with("krysta-google-auto-switch", enabled, !self.local_backup_busy, move |_, cx| {
                    let _ = weak.update(cx, |page, cx| page.toggle_auto_backup(cx));
                })))
            .child(div().p(px(12.)).rounded(px(8.)).bg(hex(theme::DARK_BACKGROUND)).flex().flex_col().gap(px(10.))
                .child(div().flex().justify_between().items_center()
                    .child(div().font_weight(FontWeight::BOLD).child("Cloud saves"))
                    .child(div().text_size(px(12.)).child(if connected { if pl { "Połączono" } else { "Connected" } } else if pl { "Wymagane połączenie" } else { "Connection required" })))
                .child(button("google-compact-locations", ButtonTheme::Outline).label(if pl { "Zarządzaj lokalizacjami zapisów" } else { "Manage save locations" })
                    .disabled(self.local_backup_busy).on_click(cx.listener(|page, _, _, cx| page.google_locations_action(false, None, cx))))
                .child(button("google-compact-check", ButtonTheme::Primary).w_full().label(if self.local_backup_busy { if pl { "Sprawdzanie..." } else { "Checking..." } } else if pl { "Sprawdź ponownie" } else { "Check again" })
                    .disabled(self.local_backup_busy || !connected || !enabled).on_click(cx.listener(|page, _, _, cx| page.google_check_again(cx))))
                .child(div().text_size(px(12.)).child(if pl { "Zakres: wykryte zapisy i dodane lokalizacje. Przywracanie wyłącznie ręcznie." } else { "Scope: discovered saves and custom locations. Restore is manual." })))
            .child(button("google-compact-advanced", ButtonTheme::Outline).label(if connected { if pl { "Połączenie i kopie zapasowe" } else { "Connection and backups" } } else if pl { "Połącz Google Drive" } else { "Connect Google Drive" })
                .on_click(cx.listener(|page, _, _, cx| {
                    if let Some(o) = page.options.as_mut() { o.category = "krysta_cloud"; }
                    page.google_open = true;
                    cx.notify();
                })));
        if let Some(locations) = &self.google_locations {
            body = body.child(div().font_weight(FontWeight::BOLD).child(if pl { "Dodatkowe lokalizacje" } else { "Custom locations" }));
            if locations.is_empty() { body = body.child(div().text_size(px(12.)).child(if pl { "Brak dodatkowych lokalizacji." } else { "No custom locations." })); }
            for (raw, label) in locations {
                let raw_key = raw.clone();
                body = body.child(div().flex().items_center().gap(px(8.)).child(div().flex_1().min_w_0().text_size(px(12.)).child(label.clone()))
                    .child(button(gpui::SharedString::from(format!("google-remove-{raw}")), ButtonTheme::Outline)
                        .label(if pl { "Usuń z synchronizacji" } else { "Untrack" }).disabled(self.local_backup_busy)
                        .on_click(cx.listener(move |page, _, _, cx| page.google_locations_action(false, Some(raw_key.clone()), cx)))));
            }
            body = body.child(text_field("google-save-path", &self.google_save_path, if pl { "Pełna ścieżka do zapisów gry" } else { "Absolute path to game saves" }, FieldTheme::Dark))
                .child(button("google-add-location", ButtonTheme::Outline).label(if pl { "Dodaj lokalizację" } else { "Add location" }).disabled(self.local_backup_busy)
                    .on_click(cx.listener(|page, _, _, cx| page.google_locations_action(true, None, cx))));
        }
        if let Some(result) = &self.google_result {
            body = body.child(div().text_size(px(13.)).child(match result { Ok(message) => message.clone(), Err(message) => message.clone() }));
        }
        body
    }

    fn google_check_again(&mut self, cx: &mut Context<Self>) {
        if self.local_backup_busy { return; }
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        self.local_backup_busy = true;
        self.google_result = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let _ = tx.send(crate::services::krysta_auto_backup::check_google_now(&game));
        });
        cx.spawn(async move |page, cx| {
            let result = rx.await.unwrap_or_else(|_| Err("Google sync failed".into()));
            let _ = page.update(cx, |page, cx| {
                page.local_backup_busy = false;
                page.google_result = Some(result.map(|_| "Google Drive ✓".into()));
                cx.notify();
            });
        }).detach();
    }

    fn google_transfer(&mut self, upload: Option<String>, cx: &mut Context<Self>) {
        if self.local_backup_busy {
            return;
        }
        let Some(token) = self.google_token.clone() else {
            return;
        };
        let id = upload
            .clone()
            .unwrap_or_else(|| self.google_id.read(cx).as_str().trim().to_string());
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        self.local_backup_busy = true;
        self.google_result = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let result = (|| {
                let access = token.lock().map_err(|_| "Błąd sesji Google".to_string())?
                    .access_token()?;
                let ctx = ctx::try_ctx().ok_or_else(|| "Cloud save service unavailable".to_string())?;
                if upload.is_some() {
                    krysta_backup::google::upload(&ctx, &game, &id, &access)
                } else {
                    krysta_backup::google::download(&ctx, &game, &id, &access)
                }
            })();
            let _ = tx.send(result);
        });
        cx.spawn(async move |page, cx| {
            let result = rx
                .await
                .unwrap_or_else(|_| Err("Google transfer failed".into()));
            let _ = page.update(cx, |page, cx| {
                page.local_backup_busy = false;
                page.google_result = Some(result.map(|_| "Google Drive ✓".into()));
                page.local_backup_list = None;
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

    fn toggle_auto_backup(&mut self, cx: &mut Context<Self>) {
        use crate::services::krysta_auto_backup as auto;
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        let result = auto::set_enabled(&game, !auto::enabled(&game));
        self.local_backup_result = result.err().map(Err);
        cx.notify();
    }

    fn enable_google_auto(&mut self, cx: &mut Context<Self>) {
        use crate::components::modal::{self, Confirm};
        let Some(token) = self.google_token.clone() else { return };
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        let page = cx.entity().downgrade();
        let confirm = Confirm::new(
            self.tr("krysta_backup.select_google"),
            self.tr("krysta_backup.google_switch_warning"),
            self.tr("krysta_backup.select_google"),
            self.tr("krysta_auth.cancel"),
            false,
            move |_, cx| {
                let result = crate::services::krysta_auto_backup::select_google(&game, token);
                let _ = page.update(cx, |page, cx| {
                    page.google_result = Some(result.map(|_| page.tr("krysta_backup.auto_enabled").to_string()));
                    cx.notify();
                });
            },
        );
        modal::confirm(confirm, cx);
    }

    fn select_hydra_cloud(&mut self, cx: &mut Context<Self>) {
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        self.local_backup_result = Some(
            crate::services::krysta_auto_backup::select_hydra(&game)
                .map(|_| self.tr("krysta_backup.hydra_selected").to_string()),
        );
        cx.notify();
    }

    fn enable_webdav_auto(&mut self, cx: &mut Context<Self>) {
        use crate::services::krysta_auto_backup as auto;
        let endpoint = self.webdav_endpoint.read(cx).as_str().trim().to_owned();
        let user = self.webdav_user.read(cx).as_str().trim().to_owned();
        let password = self.webdav_password.read(cx).as_str().to_owned();
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        let result = (|| {
            if auto::google_selected(&game) {
                return Err("Najpierw przełącz dostawcę na Hydra Cloud.".to_owned());
            }
            if user.is_empty() || password.is_empty() {
                return Err("Podaj użytkownika i hasło WebDAV".to_owned());
            }
            krysta_backup::webdav::validate_endpoint(&endpoint)?;
            auto::set_destination(&game, auto::Destination::WebDav { endpoint, user, password })
        })();
        self.webdav_result = Some(result.map(|_| self.tr("krysta_backup.auto_enabled").to_string()));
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
        let game = GameId::new(&self.route.shop, &self.route.object_id);
        let google_selected = crate::services::krysta_auto_backup::google_selected(&game);
        panel = panel
            .child(div().child(self.tr("krysta_backup.provider")))
            .child(div().child(self.tr(if google_selected {
                "krysta_backup.provider_google"
            } else {
                "krysta_backup.provider_hydra"
            })));
        if google_selected {
            let pl = crate::app::i18n().language().starts_with("pl");
            let connected = crate::services::krysta_auto_backup::has_destination(&game);
            panel = panel.child(div().rounded(px(8.)).p(px(12.)).bg(hex(theme::DARK_BACKGROUND)).flex().flex_col().gap(px(8.))
                .child(div().font_weight(FontWeight::BOLD).child("Google Drive"))
                .child(div().child(if connected { if pl { "Połączono w tej sesji" } else { "Connected for this session" } } else if pl { "Wymagane połączenie" } else { "Connection required" }))
                .child(crate::components::button("krysta-google-check", crate::components::ButtonTheme::Outline)
                    .label(if self.local_backup_busy { if pl { "Sprawdzanie..." } else { "Checking..." } } else if pl { "Sprawdź ponownie" } else { "Check again" })
                    .disabled(self.local_backup_busy || !connected)
                    .on_click(cx.listener(|page, _, _, cx| page.google_check_again(cx))))
                .child(div().text_size(px(12.)).child(if pl { "Synchronizowane są wykryte zapisy gry. Przywracanie wymaga ręcznego potwierdzenia." } else { "Detected game saves are backed up. Restoring needs explicit confirmation." })));
            panel = panel.child(div().child(self.tr("krysta_backup.google_provider_note")))
                .child(div().id("krysta-provider-hydra").cursor_pointer().py(px(6.))
                    .on_click(cx.listener(|page, _, _, cx| page.select_hydra_cloud(cx)))
                    .child(self.tr("krysta_backup.select_hydra")));
        } else {
            panel = panel.child(div().child(self.tr("krysta_backup.select_google_note")));
        }
        let auto_enabled = crate::services::krysta_auto_backup::enabled(&game);
        panel = panel.child(div().child(self.tr("krysta_backup.auto_note"))).child(
            div().id("krysta-auto-backup").cursor_pointer().py(px(6.))
                .on_click(cx.listener(|page, _, _, cx| page.toggle_auto_backup(cx)))
                .child(self.tr(if auto_enabled { "krysta_backup.auto_off" } else { "krysta_backup.auto_on" })),
        );
        if crate::services::krysta_auto_backup::has_destination(&game) {
            panel = panel.child(div().id("krysta-auto-cloud-stop").cursor_pointer().py(px(6.))
                .on_click(cx.listener(|page, _, _, cx| {
                    let game = GameId::new(&page.route.shop, &page.route.object_id);
                    crate::services::krysta_auto_backup::clear_destination(&game);
                    cx.notify();
                }))
                .child(self.tr("krysta_backup.auto_cloud_stop")));
        }
        panel = panel.child(
            div()
                .id("krysta-list-backups")
                .cursor_pointer()
                .py(px(6.))
                .on_click(cx.listener(|page, _, _, cx| page.load_krysta_backups(cx)))
                .child(self.tr("krysta_backup.list")),
        );
        if !google_selected {
            panel = panel.child(
                div()
                    .id("krysta-google-toggle")
                    .cursor_pointer()
                    .py(px(6.))
                    .on_click(cx.listener(|page, _, _, cx| page.toggle_google(cx)))
                    .child(self.tr("krysta_backup.google")),
            );
        }
        if self.google_open || google_selected {
            use crate::components::text_field::{FieldTheme, text_field};
            panel = panel
                .child(div().child(self.tr("krysta_backup.google_note")))
                .child(text_field(
                    "google-config",
                    &self.google_config,
                    self.tr("krysta_backup.google_config"),
                    FieldTheme::Dark,
                ))
                .child(
                    div()
                        .id("google-connect")
                        .cursor_pointer()
                        .py(px(6.))
                        .on_click(cx.listener(|page, _, _, cx| page.connect_google(cx)))
                        .child(self.tr("krysta_backup.google_connect")),
                )
                .child(text_field(
                    "google-id",
                    &self.google_id,
                    "UUID",
                    FieldTheme::Dark,
                ))
                .child(
                    div()
                        .id("google-download")
                        .cursor_pointer()
                        .py(px(6.))
                        .on_click(cx.listener(|page, _, _, cx| page.google_transfer(None, cx)))
                        .child(self.tr("krysta_backup.google_download")),
                );
            if self.google_token.is_some() {
                panel = panel.child(div().id("google-auto-upload").cursor_pointer().py(px(6.))
                    .on_click(cx.listener(|page, _, _, cx| page.enable_google_auto(cx)))
                    .child(self.tr("krysta_backup.select_google")));
            }
            if let Some(result) = &self.google_result {
                panel = panel.child(div().child(match result {
                    Ok(message) => message.clone(),
                    Err(error) => format!("{} {error}", self.tr("krysta_backup.failed")),
                }));
            }
        }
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
            panel = panel.child(div().id("webdav-auto-upload").cursor_pointer().py(px(6.))
                .on_click(cx.listener(|page, _, _, cx| page.enable_webdav_auto(cx)))
                .child(self.tr("krysta_backup.auto_webdav")));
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
                if (self.google_open || google_selected) && self.google_token.is_some() {
                    let id = backup.id.clone();
                    panel = panel.child(
                        div()
                            .id(gpui::SharedString::from(format!("google-upload-{id}")))
                            .cursor_pointer()
                            .py(px(6.))
                            .on_click(cx.listener(move |page, _, _, cx| {
                                page.google_transfer(Some(id.clone()), cx)
                            }))
                            .child(format!(
                                "{} {} · {}",
                                self.tr("krysta_backup.webdav_upload"),
                                backup.created_at,
                                backup.id
                            )),
                    );
                }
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

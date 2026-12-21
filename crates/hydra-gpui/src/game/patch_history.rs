//! On-demand Steam patch announcements. These are news, not install status.
use std::time::{SystemTime, UNIX_EPOCH};

use gpui::{
    Context, FontWeight, InteractiveElement, IntoElement, ParentElement,
    StatefulInteractiveElement, Styled, StyledImage, div, img, prelude::*, px,
};
use hydra_core::krysta_patches::{self, Patch};

use super::GamePage;
use crate::theme::{self, hex, white};

impl GamePage {
    fn refresh_krysta_patches(&mut self, cx: &mut Context<Self>) {
        if self.patch_loading || self.route.shop != "steam" {
            return;
        }
        let id = self.route.object_id.clone();
        if id.is_empty() || id.len() > 10 || !id.bytes().all(|c| c.is_ascii_digit()) {
            return;
        }
        let db = crate::app::db();
        let cache_key = format!("krysta-patch-history:{id}");
        let cached: Vec<Patch> = db.get(&cache_key).unwrap_or_default();
        self.patch_history = Some(cached.clone());
        self.patch_attempted = true;
        self.patch_loading = true;
        self.patch_error = false;
        cx.notify();

        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let http = hydra_store::http_client();
            let news_key = format!("krysta-game-news:{id}");
            let news = match krysta_patches::fetch_news(&http, &id) {
                Ok(items) => { let _ = db.put(&news_key, &items); items },
                Err(_) => db.get(&news_key).unwrap_or_default(),
            };
            let result = krysta_patches::fetch(&http, &id).map(|feed| {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or_default();
                let patches = krysta_patches::merge(cached, &feed, now);
                if let Err(error) = db.put(&cache_key, &patches) {
                    log::warn!("Failed to save Krysta patch history: {error}");
                }
                let _ = db.put(&format!("krysta-patch-checked:{id}"), &now);
                patches
            });
            let _ = tx.send((result, news));
        });
        cx.spawn(async move |page, cx| {
            let result = rx.await;
            let _ = page.update(cx, |page, cx| {
                page.patch_loading = false;
                match result {
                    Ok((Ok(patches), news)) => { page.patch_history = Some(patches); page.krysta_news = news; }
                    Ok((Err(_), news)) => { page.krysta_news = news; page.patch_error = true; }
                    _ => page.patch_error = true,
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_krysta_patches(
        &mut self,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement + use<>> {
        if self.route.shop != "steam"
            || self.route.object_id.is_empty()
            || self.route.object_id.len() > 10
            || !self.route.object_id.bytes().all(|c| c.is_ascii_digit())
        {
            return None;
        }
        if !self.patch_attempted {
            self.patch_attempted = true;
            let db = crate::app::db();
            let key = format!("krysta-patch-checked:{}", self.route.object_id);
            let now = SystemTime::now().duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs() as i64).unwrap_or_default();
            self.krysta_news = db.get(&format!("krysta-game-news:{}", self.route.object_id)).unwrap_or_default();
            let checked: i64 = db.get(&key).unwrap_or_default();
            if checked <= 0 || now < checked || now.saturating_sub(checked) >= 21600 {
                self.refresh_krysta_patches(cx);
            } else {
                let cache_key = format!("krysta-patch-history:{}", self.route.object_id);
                self.patch_history = Some(db.get(&cache_key).unwrap_or_default());
            }
        }
        let id = self.route.object_id.clone();
        let pl = crate::app::i18n().language().starts_with("pl");
        let mut news_rail = div().id("krysta-game-news").w_full().min_w_0().flex().gap(px(12.)).overflow_x_scroll();
        for item in self.krysta_news.iter().take(20) {
            let key = format!("news:{}", item.id);
            if let Some(url) = &item.image { self.images.request(&key, url, super::media::Recipe::MaxWidth(520)); }
            let art = self.images.get(&key).map(|i| i.image.still());
            let date = chrono::DateTime::from_timestamp(item.published, 0).map(|d| d.format("%d.%m.%Y").to_string()).unwrap_or_default();
            let url = format!("https://steamcommunity.com/games/{id}/announcements/detail/{}", item.id);
            news_rail = news_rail.child(div().id(gpui::SharedString::from(key)).flex_none().w(px(250.)).flex().flex_col().gap(px(5.))
                .rounded(px(6.)).p(px(8.)).bg(hex(theme::DARK_BACKGROUND)).cursor_pointer()
                .on_click(move |_, _, _| crate::services::checkout::open_external(&url))
                .child(div().text_size(px(12.)).child(date))
                .child(div().w_full().h(px(134.)).rounded(px(4.)).overflow_hidden()
                    .when_some(art, |d, image| d.child(img(image).size_full().object_fit(gpui::ObjectFit::Cover))))
                .child(div().font_weight(FontWeight::BOLD).text_size(px(13.)).child(item.title.clone())));
        }
        let mut panel = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(16.))
            .rounded(px(8.))
            .bg(hex(theme::BACKGROUND))
            .border_1()
            .border_color(white(0.08))
            .child(div().text_size(px(20.)).font_weight(FontWeight::BOLD).child(if pl { "Co nowego w grze" } else { "What's new in the game" }))
            .when(!self.krysta_news.is_empty(), |d| d.child(news_rail))
            .child(div().font_weight(FontWeight::BOLD).child(self.tr("krysta_patches.title")))
            .child(
                div()
                    .text_size(px(13.))
                    .child(self.tr("krysta_patches.note")),
            )
            .child(
                div()
                    .id("krysta-patches-refresh")
                    .cursor_pointer()
                    .text_color(hex(theme::BODY))
                    .py(px(6.))
                    .on_click(cx.listener(|page, _, _, cx| page.refresh_krysta_patches(cx)))
                    .child(if self.patch_loading {
                        self.tr("krysta_patches.loading")
                    } else {
                        self.tr("krysta_patches.refresh")
                    }),
            );
        let watching = crate::services::krysta_patch_watch::enabled(&crate::app::db(), &id);
        let watch_id = id.clone();
        let title = self.title.to_string();
        panel = panel.child(
            div().id("krysta-patches-watch").cursor_pointer().py(px(6.))
                .text_color(hex(theme::BODY))
                .on_click(cx.listener(move |_, _, _, cx| {
                    let db = crate::app::db();
                    let old = crate::services::krysta_patch_watch::enabled(&db, &watch_id);
                    if let Err(error) = crate::services::krysta_patch_watch::set_enabled(&db, &watch_id, &title, !old) {
                        log::warn!("Could not save patch watch: {error}");
                    }
                    cx.notify();
                }))
                .child(self.tr(if watching { "krysta_patches.watch_off" } else { "krysta_patches.watch_on" })),
        );
        if let Some(watch) = crate::services::krysta_patch_watch::snapshot(&crate::app::db(), &id)
            .filter(|w| w.enabled)
        {
            let status = match watch.update_required {
                Some(true) => "krysta_patches.update_required",
                Some(false) => "krysta_patches.no_update_reported",
                None => "krysta_patches.state_unknown",
            };
            panel = panel.child(div().child(self.tr(status)));
            if let Some(build) = watch.build_id {
                panel = panel.child(div().child(format!("{} {build}", self.tr("krysta_patches.installed_build"))));
            }
            if let Some(percent) = watch.download_percent {
                panel = panel.child(div().child(format!("{percent}%")));
            }
            for change in watch.builds.iter().take(10) {
                let date = chrono::DateTime::from_timestamp(change.detected_at, 0)
                    .map(|d| d.format("%Y-%m-%d").to_string()).unwrap_or_default();
                panel = panel.child(div().child(format!("{date} · {} → {}", change.from, change.to)));
            }
        }
        if self.patch_error {
            panel = panel.child(div().child(self.tr("krysta_patches.error")));
        }
        if let Some(patches) = &self.patch_history {
            if patches.is_empty() && !self.patch_loading && !self.patch_error {
                panel = panel.child(div().child(self.tr("krysta_patches.empty")));
            }
            for patch in patches.iter().take(20) {
                let url = format!(
                    "https://steamcommunity.com/games/{id}/announcements/detail/{}",
                    patch.id
                );
                let date = chrono::DateTime::from_timestamp(patch.published, 0)
                    .map(|d| d.format("%Y-%m-%d").to_string())
                    .unwrap_or_default();
                panel = panel.child(
                    div()
                        .id(gpui::SharedString::from(format!(
                            "krysta-patch-{}",
                            patch.id
                        )))
                        .cursor_pointer()
                        .py(px(4.))
                        .text_color(hex(theme::BODY))
                        .on_click(move |_, _, _| crate::services::checkout::open_external(&url))
                        .child(format!("{date} · {}", patch.title)),
                );
            }
        }
        Some(panel)
    }
}

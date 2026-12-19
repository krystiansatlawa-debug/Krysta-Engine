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
        if let Some(result) = &self.local_backup_result {
            panel = panel.child(div().text_size(px(13.)).child(match result {
                Ok(path) => format!("{} {path}", self.tr("krysta_backup.saved")),
                Err(error) => format!("{} {error}", self.tr("krysta_backup.failed")),
            }));
        }
        panel
    }
}

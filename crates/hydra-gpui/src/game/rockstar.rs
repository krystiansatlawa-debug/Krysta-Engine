use super::GamePage;
use crate::services::krysta_rockstar as rockstar;
use crate::theme::{self, hex, white};
use gpui::{
    Context, FontWeight, IntoElement, ParentElement, StatefulInteractiveElement, Styled, div,
    prelude::*, px,
};

impl GamePage {
    fn open_rockstar(&mut self, cx: &mut Context<Self>) {
        let page = cx.entity().downgrade();
        rockstar::open(cx, move |result, cx| {
            let _ = page.update(cx, |page, cx| {
                page.rockstar_result = result.err().map(Err);
                cx.notify();
            });
        });
    }

    fn read_rockstar(&mut self, cx: &mut Context<Self>) {
        if self.rockstar_busy {
            return;
        }
        let Some((title, platform)) = rockstar::title(&self.route.shop, &self.route.object_id)
        else {
            return;
        };
        let token = match rockstar::token() {
            Ok(token) => token,
            Err(error) => {
                self.rockstar_result = Some(Err(error));
                cx.notify();
                return;
            }
        };
        self.rockstar_busy = true;
        self.rockstar_result = None;
        cx.notify();
        let (tx, rx) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let _ = tx.send(rockstar::awards(token, title, platform));
        });
        cx.spawn(async move |page, cx| {
            let result = rx.await.unwrap_or_else(|_| Err("Odczyt przerwany".into()));
            let _ = page.update(cx, |page, cx| {
                page.rockstar_busy = false;
                page.rockstar_result = Some(result);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn render_krysta_rockstar(
        &self,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement + use<>> {
        rockstar::title(&self.route.shop, &self.route.object_id)?;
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
                    .child("Rockstar Games"),
            )
            .child(
                div()
                    .id("krysta-rockstar-open")
                    .cursor_pointer()
                    .on_click(cx.listener(|page, _, _, cx| page.open_rockstar(cx)))
                    .child(self.tr("krysta_accounts.open_rockstar")),
            )
            .child(
                div()
                    .id("krysta-rockstar-read")
                    .cursor_pointer()
                    .on_click(cx.listener(|page, _, _, cx| page.read_rockstar(cx)))
                    .child(if self.rockstar_busy {
                        self.tr("krysta_accounts.busy")
                    } else {
                        self.tr("krysta_accounts.read")
                    }),
            )
            .child(
                div()
                    .id("krysta-rockstar-close")
                    .cursor_pointer()
                    .on_click(cx.listener(|_, _, _, cx| {
                        rockstar::close(cx);
                    }))
                    .child(self.tr("krysta_accounts.close")),
            );
        match &self.rockstar_result {
            Some(Ok(ids)) => {
                panel = panel.child(format!(
                    "{}: {}",
                    self.tr("krysta_accounts.unlocked"),
                    ids.len()
                ));
                for id in ids {
                    panel = panel.child(id.clone());
                }
            }
            Some(Err(error)) => panel = panel.child(error.clone()),
            None => {}
        }
        Some(panel)
    }
}

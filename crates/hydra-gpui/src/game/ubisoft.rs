use super::GamePage;
use crate::services::krysta_ubisoft as ubisoft;
use crate::theme::{self, hex, white};
use gpui::{
    Context, FontWeight, IntoElement, ParentElement, StatefulInteractiveElement, Styled, div,
    prelude::*, px,
};

impl GamePage {
    fn open_ubisoft(&mut self, cx: &mut Context<Self>) {
        let page = cx.entity().downgrade();
        ubisoft::open(cx, move |result, cx| {
            let _ = page.update(cx, |page, cx| {
                page.ubisoft_result = result.err().map(Err);
                cx.notify();
            });
        });
    }
    fn read_ubisoft(&mut self, cx: &mut Context<Self>) {
        if self.ubisoft_busy {
            return;
        }
        let title = self.title.to_string();
        let (tx, rx) = futures::channel::oneshot::channel();
        let result = ubisoft::read_session(move |session| {
            std::thread::spawn(move || {
                let result = session.and_then(|(ticket, id)| ubisoft::awards(ticket, id, title));
                let _ = tx.send(result);
            });
        });
        if let Err(error) = result {
            self.ubisoft_result = Some(Err(error));
            cx.notify();
            return;
        }
        self.ubisoft_busy = true;
        self.ubisoft_result = None;
        cx.notify();
        cx.spawn(async move |page, cx| {
            let result = rx.await.unwrap_or_else(|_| Err("Odczyt przerwany".into()));
            let _ = page.update(cx, |page, cx| {
                page.ubisoft_busy = false;
                page.ubisoft_result = Some(result);
                cx.notify();
            });
        })
        .detach();
    }
    pub(super) fn render_krysta_ubisoft(
        &self,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement + use<>> {
        if !matches!(self.route.shop.as_str(), "custom" | "ubisoft" | "steam") {
            return None;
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
            .child(
                div()
                    .text_size(px(20.))
                    .font_weight(FontWeight::BOLD)
                    .child("Ubisoft Connect"),
            )
            .child(
                div()
                    .id("krysta-ubi-open")
                    .cursor_pointer()
                    .on_click(cx.listener(|page, _, _, cx| page.open_ubisoft(cx)))
                    .child(self.tr("krysta_accounts.open_ubisoft")),
            )
            .child(
                div()
                    .id("krysta-ubi-read")
                    .cursor_pointer()
                    .on_click(cx.listener(|page, _, _, cx| page.read_ubisoft(cx)))
                    .child(if self.ubisoft_busy {
                        self.tr("krysta_accounts.busy")
                    } else {
                        self.tr("krysta_accounts.read")
                    }),
            )
            .child(
                div()
                    .id("krysta-ubi-close")
                    .cursor_pointer()
                    .on_click(cx.listener(|_, _, _, cx| {
                        ubisoft::close(cx);
                    }))
                    .child(self.tr("krysta_accounts.close")),
            );
        match &self.ubisoft_result {
            Some(Ok(items)) => {
                panel = panel.child(format!(
                    "{}: {}",
                    self.tr("krysta_accounts.unlocked"),
                    items.len()
                ));
                for item in items {
                    panel = panel.child(item.clone());
                }
            }
            Some(Err(error)) => panel = panel.child(error.clone()),
            None => {}
        }
        Some(panel)
    }
}

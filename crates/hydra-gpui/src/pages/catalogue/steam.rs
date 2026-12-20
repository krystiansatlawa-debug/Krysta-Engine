//! Steam Store browsing alongside the existing Hydra catalogue.
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use gpui::{AnyElement, Context, Entity, FontWeight, IntoElement, ParentElement, RenderImage,
    StatefulInteractiveElement, InteractiveElement, Styled, Window, div, prelude::*, px};
use gpui_elements::editable_text::EditableTextState;
use hydra_core::steam_catalogue::{self, Game, Page, View};

use super::CataloguePage;
use crate::{app, ui_thread};
use crate::components::text_field::{FieldTheme, text_field};
use crate::nav::{GameRoute, NavEvent};
use crate::theme::{self, hex, white};

pub(super) struct SteamState {
    pub query: Entity<EditableTextState>,
    pub query_text: String,
    pub view: View,
    tag: Option<u32>,
    pub offset: usize,
    request: u64,
    cancelled: Arc<AtomicBool>,
    started: bool,
    loading: bool,
    error: bool,
    page: Option<Page>,
    featured: Vec<Game>,
    slide: usize,
    shelves: Vec<(View, Page)>,
    images: HashMap<String, Arc<RenderImage>>,
}

impl SteamState {
    pub fn new(cx: &mut Context<CataloguePage>) -> Self {
        Self {
            query: crate::components::text_field::text_state(cx),
            query_text: String::new(), view: View::Trending, tag: None, offset: 0,
            request: 0, cancelled: Arc::new(AtomicBool::new(false)), started: false, loading: false, error: false,
            page: None, featured: Vec::new(), slide: 0, shelves: Vec::new(), images: HashMap::new(),
        }
    }

    pub fn release(&mut self, retired: &mut Vec<Arc<RenderImage>>) {
        self.cancelled.store(true, Ordering::Relaxed);
        retired.extend(self.images.drain().map(|(_, image)| image));
        self.started = false;
        self.request += 1;
    }
}

fn label(view: View, pl: bool) -> &'static str {
    match (view, pl) {
        (View::Trending, true) => "Nowe i popularne", (View::Trending, false) => "New & trending",
        (View::New, true) => "Najnowsze premiery", (View::New, false) => "New releases",
        (View::Top, true) => "Bestsellery", (View::Top, false) => "Top sellers",
        (View::Played, true) => "Najczęściej grane", (View::Played, false) => "Most played",
        (View::Upcoming, true) => "Nadchodzące", (View::Upcoming, false) => "Upcoming",
        (View::Rated, true) => "Najlepiej oceniane", (View::Rated, false) => "Top rated",
        (View::Alphabetical, true) => "Alfabetycznie", (View::Alphabetical, false) => "Alphabetical",
        (View::All, true) => "Wszystkie gry", (View::All, false) => "All games",
    }
}

fn pill(id: impl Into<gpui::ElementId>, text: &str, active: bool) -> gpui::Stateful<gpui::Div> {
    div().id(id).cursor_pointer().px(px(12.)).py(px(8.)).rounded(px(8.))
        .bg(if active { hex(0x2a475e) } else { hex(0x1b2838) })
        .text_color(if active { hex(0x66c0f4) } else { hex(0xc7d5e0) })
        .border_1().border_color(if active { white(0.25) } else { theme::border() })
        .child(text.to_owned())
}

impl CataloguePage {
    pub(super) fn steam_refresh(&mut self, debounce: bool, cx: &mut Context<Self>) {
        self.steam.cancelled.store(true, Ordering::Relaxed);
        self.steam.cancelled = Arc::new(AtomicBool::new(false));
        self.steam.request += 1;
        let request = self.steam.request;
        self.steam.started = true;
        self.steam.loading = true;
        self.steam.error = false;
        self.steam.page = None;
        self.steam.featured.clear();
        self.steam.slide = 0;
        self.steam.shelves.clear();
        let view = self.steam.view;
        let query = self.steam.query_text.clone();
        let offset = self.steam.offset;
        let tag = self.steam.tag;
        let query_is_empty = query.is_empty();
        let pl = super::language() == "pl";
        self.steam_task = Some(cx.spawn(async move |this, cx| {
            if debounce {
                cx.background_executor().timer(Duration::from_millis(400)).await;
            }
            let result = cx.background_executor().spawn(async move {
                if !crate::services::games::running_keys().is_empty() {
                    return Err("Gameplay active".to_string());
                }
                steam_catalogue::fetch(&hydra_store::http_client(), view, &query, offset, tag, pl)
            }).await;
            let _ = this.update(cx, |page: &mut CataloguePage, cx| {
                if page.steam.request != request { return; }
                page.steam.loading = false;
                match result {
                    Ok(result) => {
                        page.retired.extend(page.steam.images.drain().map(|(_, i)| i));
                        let games = result.games.clone();
                        page.steam.page = Some(result);
                        for game in games { page.steam_cover(game, request, cx); }
                        if view == View::Trending && offset == 0 && tag.is_none() && query_is_empty {
                            page.steam_extras(request, pl, cx);
                        }
                    }
                    Err(error) => {
                        log::warn!("Steam catalogue: {error}");
                        page.steam.error = true;
                    }
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn steam_extras(&mut self, request: u64, pl: bool, cx: &mut Context<Self>) {
        let weak = cx.entity().downgrade();
        let cancelled = self.steam.cancelled.clone();
        std::thread::spawn(move || {
            let client = hydra_store::http_client();
            if cancelled.load(Ordering::Relaxed) || !crate::services::games::running_keys().is_empty() { return; }
            if let Ok(games) = steam_catalogue::featured(&client, pl) {
                let weak = weak.clone();
                ui_thread::invoke(move |cx| {
                    let _ = weak.update(cx, |page: &mut CataloguePage, cx| {
                        if !page.steam_live || page.steam.request != request { return; }
                        page.steam.featured = games.clone();
                        for game in games { page.steam_cover(game, request, cx); }
                        cx.notify();
                    });
                });
            }
            for view in [View::New, View::Top, View::Upcoming, View::Rated] {
                if cancelled.load(Ordering::Relaxed) || !crate::services::games::running_keys().is_empty() { break; }
                let Ok(result) = steam_catalogue::fetch(&client, view, "", 0, None, pl) else { continue };
                let weak = weak.clone();
                ui_thread::invoke(move |cx| {
                    let _ = weak.update(cx, |page: &mut CataloguePage, cx| {
                        if !page.steam_live || page.steam.request != request { return; }
                        for game in result.games.iter().take(6) { page.steam_cover(game.clone(), request, cx); }
                        page.steam.shelves.push((view, result));
                        cx.notify();
                    });
                });
            }
        });
    }

    fn steam_cover(&mut self, game: Game, request: u64, cx: &mut Context<Self>) {
        let scale = app::scale();
        let weak = cx.entity().downgrade();
        app::loader().run(move |http| {
            let source: hydra_media::images::Source = game.image.into();
            let Some(img) = hydra_media::images::fetch(http, &source)
                .and_then(|bytes| hydra_media::images::open_bytes(&bytes)) else { return };
            let w = (460. * scale).ceil() as u32;
            let h = (215. * scale).ceil() as u32;
            let image = crate::images::render_image(img.resize_to_fill(w, h, image::imageops::FilterType::CatmullRom).to_rgba8());
            ui_thread::invoke(move |cx| {
                let _ = weak.update(cx, |page, cx| {
                    if page.steam.request == request && page.steam_live {
                        if let Some(old) = page.steam.images.insert(game.id, image) {
                            page.retired.push(old);
                        }
                        cx.notify();
                    } else { page.retired.push(image); }
                });
            });
        });
    }

    fn steam_view(&mut self, view: View, cx: &mut Context<Self>) {
        self.steam.view = view;
        self.steam.offset = 0;
        self.steam.tag = None;
        if view == View::Played {
            self.steam.query_text.clear();
            self.steam.query.update(cx, |field, cx| field.emplace("", cx));
        }
        self.steam_refresh(false, cx);
    }

    fn steam_add(&mut self, game: &Game, cx: &mut Context<Self>) {
        let key = format!("steam:{}", game.id);
        if app::library_keys().contains(&key) || !self.adding.insert(key.clone()) { return; }
        let (db, api) = (app::db(), app::api());
        let (id, title) = (game.id.clone(), game.title.clone());
        let weak = cx.entity().downgrade();
        ui_thread::spawn("steam-add-to-library", move || {
            hydra_core::library_actions::add_to_library(&db, &api, "steam", &id, &title, None)
        }, move |result, cx| {
            if let Err(error) = result { log::warn!("Steam add to library: {error}"); }
            let _ = weak.update(cx, |page, cx| { page.adding.remove(&key); cx.notify(); });
            crate::shell::reload_library(cx);
        });
        cx.notify();
    }

    pub(super) fn source_toggle(&mut self, cx: &mut Context<Self>) -> gpui::Div {
        div().flex().gap(px(8.))
            .child(pill("catalogue-source-steam", "Steam", self.steam_live)
                .on_click(cx.listener(|page, _, _, cx| {
                    if !page.steam_live {
                        page.steam_live = true;
                        page.scroll.reset();
                        if !page.steam.started { page.steam_refresh(false, cx); }
                        cx.notify();
                    }
                })))
            .child(pill("catalogue-source-hydra", "Hydra", !self.steam_live)
                .on_click(cx.listener(|page, _, _, cx| {
                    if page.steam_live {
                        page.steam_live = false;
                        page.steam.cancelled.store(true, Ordering::Relaxed);
                        page.steam.started = false;
                        page.steam.request += 1;
                        page.scroll.reset();
                        page.load_lists(cx);
                        page.load_metadata(cx);
                        page.schedule_onboarding(cx);
                        page.refresh(cx);
                        cx.notify();
                    }
                })))
    }

    fn steam_card(&mut self, game: &Game, scope: &str, cx: &mut Context<Self>) -> AnyElement {
        let route = GameRoute { shop: "steam".into(), object_id: game.id.clone(), title: game.title.clone() };
        let added = app::library_keys().contains(&format!("steam:{}", game.id));
        let title_route = route.clone();
        let game_copy = game.clone();
        let image = self.steam.images.get(&game.id).cloned();
        let art = div().w_full().h(px(110.)).overflow_hidden()
            .bg(hex(theme::BACKGROUND))
            .when_some(image, |d, image| d.child(gpui::img(image).w_full().h_full()));
        div().id(gpui::SharedString::from(format!("steam-{scope}-game-{}", game.id)))
            .flex().flex_col().gap(px(8.)).p(px(8.)).rounded(px(10.))
            .border_1().border_color(hex(0x2a475e)).bg(hex(0x1b2838))
            .child(div().id(gpui::SharedString::from(format!("steam-art-{}-{scope}", game.id))).cursor_pointer()
                .on_click(cx.listener(move |_, _, _, cx| cx.emit(NavEvent::game(route.clone()))))
                .child(art))
            .child(div().id(gpui::SharedString::from(format!("steam-title-{}-{scope}", game.id))).cursor_pointer().text_size(px(16.))
                .on_click(cx.listener(move |_, _, _, cx| cx.emit(NavEvent::game(title_route.clone()))))
                .font_weight(FontWeight::BOLD).text_color(hex(0xc7d5e0)).child(game.title.clone()))
            .when(!game.release.is_empty(), |d| d.child(game.release.clone()))
            .when(!game.players.is_empty(), |d| d.child(game.players.clone()))
            .when(!game.review.is_empty(), |d| d.child(game.review.clone()))
            .child(pill(gpui::SharedString::from(format!("steam-add-{}", game.id)),
                if added { "✓" } else { "+" }, added)
                .on_click(cx.listener(move |page, _, _, cx| page.steam_add(&game_copy, cx))))
            .into_any_element()
    }

    fn steam_hero(&mut self, game: &Game, pl: bool, cx: &mut Context<Self>) -> AnyElement {
        let route = GameRoute { shop: "steam".into(), object_id: game.id.clone(), title: game.title.clone() };
        let image = self.steam.images.get(&game.id).cloned();
        let art = div().w(px(460.)).h(px(215.)).bg(hex(0x1b2838))
            .when_some(image, |d, image| d.child(gpui::img(image).w_full().h_full()));
        let mut controls = div().flex().gap(px(8.));
        let index = self.steam.slide;
        let count = self.steam.featured.len();
        if count > 1 {
            controls = controls
                .child(pill("steam-hero-prev", "‹", false).on_click(cx.listener(|page, _, _, cx| {
                    let count = page.steam.featured.len();
                    if count > 0 { page.steam.slide = (page.steam.slide + count - 1) % count; }
                    cx.notify();
                })))
                .child(format!("{} / {}", index + 1, count))
                .child(pill("steam-hero-next", "›", false).on_click(cx.listener(|page, _, _, cx| {
                    let count = page.steam.featured.len();
                    if count > 0 { page.steam.slide = (page.steam.slide + 1) % count; }
                    cx.notify();
                })));
        }
        div().flex().flex_wrap().gap(px(16.)).p(px(12.)).rounded(px(8.))
            .bg(hex(0x2a475e))
            .child(div().id("steam-featured-art").cursor_pointer()
                .on_click(cx.listener(move |_, _, _, cx| cx.emit(NavEvent::game(route.clone()))))
                .child(art))
            .child(div().flex().flex_col().justify_between().gap(px(12.)).p(px(8.))
                .child(div().text_size(px(26.)).font_weight(FontWeight::BOLD)
                    .text_color(hex(0xffffff)).child(game.title.clone()))
                .child(self.steam_add_button(game, pl, cx))
                .child(controls))
            .into_any_element()
    }

    fn steam_add_button(&mut self, game: &Game, pl: bool, cx: &mut Context<Self>) -> gpui::Stateful<gpui::Div> {
        let added = app::library_keys().contains(&format!("steam:{}", game.id));
        let copy = game.clone();
        let label = if added { if pl { "W bibliotece" } else { "In library" } }
            else if pl { "Dodaj do biblioteki" } else { "Add to library" };
        pill(gpui::SharedString::from(format!("steam-hero-add-{}", game.id)), label, added)
            .on_click(cx.listener(move |page, _, _, cx| page.steam_add(&copy, cx)))
    }

    pub(super) fn render_steam(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if !self.retired.is_empty() {
            for image in self.retired.drain(..) { let _ = window.drop_image(image); }
        }
        if !self.steam.started {
            let weak = cx.entity().downgrade();
            cx.defer(move |cx| {
                let _ = weak.update(cx, |page, cx| {
                    if page.steam_live && !page.steam.started { page.steam_refresh(false, cx); }
                });
            });
        }
        let pl = super::language() == "pl";
        let home = self.steam.view == View::Trending && self.steam.query_text.is_empty()
            && self.steam.tag.is_none() && self.steam.offset == 0;
        let mut body = div().w_full().max_w(px(1000.)).mx_auto().p(px(16.))
            .flex().flex_col().gap(px(14.))
            .child(div().flex().items_center().justify_between().gap(px(12.))
                .child(self.source_toggle(cx))
                .child(text_field("steam-catalogue-search", &self.steam.query,
                    if pl { "Wpisz tytuł gry" } else { "Enter game title" }, FieldTheme::Dark)));
        if home && let Some(game) = self.steam.featured.get(self.steam.slide).cloned() {
            body = body.child(div().text_size(px(14.)).font_weight(FontWeight::BOLD)
                .text_color(hex(0xc7d5e0)).child(if pl { "WYRÓŻNIONE I POLECANE" } else { "FEATURED & RECOMMENDED" }))
                .child(self.steam_hero(&game, pl, cx));
        }
        body = body.child(div().text_size(px(22.)).font_weight(FontWeight::BOLD)
            .child(if pl { "Odkrywaj gry na Steam" } else { "Discover games on Steam" }));
        let mut tabs = div().flex().flex_wrap().gap(px(4.));
        for view in View::ALL {
            tabs = tabs.child(pill(gpui::SharedString::from(format!("steam-view-{view:?}")),
                label(view, pl), self.steam.view == view)
                .on_click(cx.listener(move |page, _, _, cx| page.steam_view(view, cx))));
        }
        body = body.child(tabs);
        if self.steam.loading {
            body = body.child(if pl { "Wczytywanie Steam…" } else { "Loading Steam…" });
        }
        if self.steam.error {
            body = body.child(div().child(if pl { "Nie udało się pobrać katalogu Steam." }
                else { "Could not load the Steam catalogue." })
                .child(pill("steam-retry", if pl { "Ponów" } else { "Retry" }, false)
                    .on_click(cx.listener(|page, _, _, cx| page.steam_refresh(false, cx)))));
        }
        if let Some(page) = self.steam.page.clone() {
            let mut rows = div().flex().flex_col().gap(px(3.));
            for game in &page.games {
                let route = GameRoute { shop: "steam".into(), object_id: game.id.clone(), title: game.title.clone() };
                let image = self.steam.images.get(&game.id).cloned();
                rows = rows.child(div().id(gpui::SharedString::from(format!("steam-row-{}", game.id)))
                    .flex().items_center().gap(px(10.)).h(px(54.)).overflow_hidden()
                    .bg(hex(0x1b2838)).hover(|s| s.bg(hex(0x35546a))).cursor_pointer()
                    .on_click(cx.listener(move |_, _, _, cx| cx.emit(NavEvent::game(route.clone()))))
                    .child(div().w(px(150.)).h_full().flex_none().bg(hex(0x2a475e))
                        .when_some(image, |d, image| d.child(gpui::img(image).w_full().h_full())))
                    .child(div().flex_1().flex().flex_col()
                        .child(div().font_weight(FontWeight::BOLD).text_color(hex(0xc7d5e0)).child(game.title.clone()))
                        .child(div().text_size(px(12.)).child(game.release.clone())))
                    .child(self.steam_add_button(game, pl, cx)));
            }
            body = body.child(rows);
            let offset = self.steam.offset;
            let mut pages = div().flex().items_center().gap(px(12.));
            if offset > 0 {
                pages = pages.child(pill("steam-prev", if pl { "Poprzednia" } else { "Previous" }, false)
                    .on_click(cx.listener(|page, _, _, cx| {
                        page.steam.offset = page.steam.offset.saturating_sub(steam_catalogue::PAGE_SIZE);
                        page.steam_refresh(false, cx);
                    })));
            }
            pages = pages.child(format!("{} / {}", offset / steam_catalogue::PAGE_SIZE + 1,
                page.total.div_ceil(steam_catalogue::PAGE_SIZE).max(1)));
            if offset + steam_catalogue::PAGE_SIZE < page.total {
                pages = pages.child(pill("steam-next", if pl { "Następna" } else { "Next" }, false)
                    .on_click(cx.listener(|page, _, _, cx| {
                        page.steam.offset += steam_catalogue::PAGE_SIZE;
                        page.steam_refresh(false, cx);
                    })));
            }
            body = body.child(pages);
        }
        let shelves = self.steam.shelves.clone();
        for (view, page) in shelves {
            let heading = div().flex().items_center().gap(px(12.))
                .child(div().text_size(px(20.)).font_weight(FontWeight::BOLD).child(label(view, pl)))
                .child(pill(gpui::SharedString::from(format!("steam-shelf-{view:?}")),
                    if pl { "Zobacz wszystkie" } else { "See all" }, false)
                    .on_click(cx.listener(move |page, _, _, cx| page.steam_view(view, cx))));
            body = body.child(heading);
            let mut shelf = div().flex().flex_wrap().gap(px(12.));
            for game in page.games.iter().take(6) {
                shelf = shelf.child(div().w(px(150.)).child(self.steam_card(game, &format!("{view:?}"), cx)));
            }
            body = body.child(shelf);
        }
        let scrolled = self.scroll.render(Instant::now(), window, body);
        div().id("catalogue-steam").size_full().bg(hex(0x182634))
            .text_color(hex(0xc7d5e0))
            .on_scroll_wheel(cx.listener(|page, ev, _, cx| {
                if page.scroll.wheel(ev) { cx.notify(); }
            }))
            .child(scrolled).into_any_element()
    }
}

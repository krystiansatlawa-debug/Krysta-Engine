//! pages/home: the Hydra Recap 2026 banner, the Hot now / Top games of the
//! week / Games to beat buttons (the flame animates while Hot is hovered),
//! Surprise me (Steam250), and twelve catalogue cards.

use std::cell::RefCell;
use std::sync::Arc;
use std::time::Instant;

use gpui::{
    BoxShadow, Context, EventEmitter, FontWeight, InteractiveElement, IntoElement, ParentElement,
    Render, RenderImage, StatefulInteractiveElement, Styled, StyledImage, Window, canvas, div, img, prelude::*,
    px, relative,
};
use hydra_core::api::{ApiError, HydraApi, Options};
use hydra_media::clip::Clip;
use serde_json::Value;

use crate::app::{self, tr};
use crate::components::game_card::{CatalogueCard, game_card};
use crate::components::skeleton::skeleton;
use crate::components::{ButtonTheme, ScrollArea, button};
use crate::geom::{POSITION_CENTER, cover_fit_at, image_aspect, scaled};
use crate::nav::{GameRoute, NavEvent, encode};
use crate::pages::home_data;
use crate::theme::{self, Tween, black, ease, hex};
use crate::{gifs, shell, ui_thread};

/// `GET /catalogue/featured?language=` (public): Big Picture's hero, with a
/// fixed "en". The main window shows the Recap banner in its place.
pub fn fetch_featured(api: &HydraApi, language: &str) -> Result<Value, ApiError> {
    api.get(
        "/catalogue/featured",
        &[("language", language.to_string())],
        Options::public(),
    )
}

/// `GET /catalogue/{category}?take=&skip=0` and one `downloadSourceIds[]`
/// per source (newest first; public). The main window takes 12, Big
/// Picture's home rows 24 (12 for the hard platinums).
pub fn fetch_catalogue(
    api: &HydraApi,
    category: &str,
    take: usize,
    sources: &[Value],
) -> Result<Value, ApiError> {
    let mut query: Vec<(&str, String)> = vec![("take", take.to_string()), ("skip", "0".into())];
    for source in sources {
        if let Some(id) = source.get("id").and_then(|v| {
            v.as_str()
                .map(str::to_string)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
        }) {
            query.push(("downloadSourceIds[]", id));
        }
    }
    api.get(&format!("/catalogue/{category}"), &query, Options::public())
}

/// The Hydra Recap 2026 banner: a 1920x620 VP9 WebM, 24 s at
/// 30 fps without sound, and its first frame as a WebP poster. The title is
/// part of the video, so nothing is drawn on it.
static RECAP_VIDEO: &[u8] = include_bytes!("../../assets/recap/recap-2026-banner.webm");
static RECAP_POSTER: &[u8] = include_bytes!("../../assets/recap/recap-2026-banner-poster.webp");
/// The banner's own 3840x1240 ratio (`aspect-ratio: 3840 / 1240`): the
/// height is known before the video loads, and narrow windows show the
/// whole frame.
const RECAP_ASPECT: f32 = 3840.0 / 1240.0;
/// `object-position: center 45%`: wide windows crop the top and bottom, and
/// the banner's title block sits a little above the middle.
const RECAP_FOCUS_Y: f32 = 0.45;
/// The hero's `max-height`, and in a window at least 800px tall.
const HERO_MAX_HEIGHT: f32 = 300.0;
const HERO_TALL_MAX_HEIGHT: f32 = 400.0;
/// `transform: scale(1.02)` on hover: the zoom added at the hover's end.
const HERO_HOVER_ZOOM: f32 = 0.02;

thread_local! {
    /// The poster, decoded once: returning to Home paints it at once.
    static RECAP_STILL: RefCell<Option<Arc<RenderImage>>> = const { RefCell::new(None) };
    /// The shuffled Steam250 list and position.
    static RANDOM: RefCell<(Vec<(String, String)>, usize)> = const { RefCell::new((Vec::new(), 0)) };
}

/// One step through the shuffled list (reshuffled at its end); `None` while
/// it is empty.
fn advance_random() -> Option<(String, String)> {
    RANDOM.with(|r| {
        let mut r = r.borrow_mut();
        if r.0.is_empty() {
            return None;
        }
        r.1 += 1;
        if r.1 == r.0.len() {
            r.1 = 0;
            r.0 = home_data::shuffled(std::mem::take(&mut r.0));
        }
        r.0.get(r.1).cloned()
    })
}

/// The game page's randomizer: loads the Steam250 list first when it is
/// empty; `done` runs on a later turn of the UI thread.
pub fn next_random_game(
    done: impl FnOnce(Option<(String, String)>, &mut gpui::App) + Send + 'static,
) {
    if RANDOM.with(|r| !r.borrow().0.is_empty()) {
        let game = advance_random();
        ui_thread::invoke(move |cx| done(game, cx));
        return;
    }
    ui_thread::spawn("steam250", home_data::steam250_list, move |list, cx| {
        RANDOM.with(|r| {
            let mut r = r.borrow_mut();
            if r.0.is_empty() {
                *r = (home_data::shuffled(list), 0);
            }
        });
        done(advance_random(), cx);
    });
}

const CATEGORIES: [&str; 3] = ["hot", "weekly", "achievements"];

/// A `grid-auto-flow: column` card row's card width when the theme's
/// .game-card has no px min-width or width.
const DEFAULT_THEME_CARD_WIDTH: f32 = 300.0;

pub struct HomePage {
    library_images: std::collections::HashMap<String, Arc<RenderImage>>,
    library_requested: std::collections::HashSet<String>,
    news_key: String,
    news_checked: Option<Instant>,
    library_news: Vec<(GameRoute, String, String, i64, String)>,
    scroll: ScrollArea,
    category: &'static str,
    loading: bool,
    request: u64,
    cards: Vec<CatalogueCard>,
    /// The banner's poster, then its newest video frame over it.
    poster: Option<Arc<RenderImage>>,
    clip: Option<Arc<Clip>>,
    frame: Option<Arc<RenderImage>>,
    hero_hover: Tween,
    hot_hovered: bool,
    random_ready: bool,
    started: Instant,
    /// Images to drop from the GPU atlas (replaced, or the page closed).
    retired: Vec<Arc<RenderImage>>,
}

impl EventEmitter<NavEvent> for HomePage {}

impl HomePage {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut page = HomePage {
            library_images: Default::default(),
            library_requested: Default::default(),
            news_key: String::new(),
            news_checked: None,
            library_news: Vec::new(),
            scroll: ScrollArea::new(),
            category: "hot",
            loading: true,
            request: 0,
            cards: Vec::new(),
            poster: RECAP_STILL.with(|s| s.borrow().clone()),
            clip: None,
            frame: None,
            hero_hover: Tween::new(0.0, 200.0, ease),
            hot_hovered: false,
            random_ready: RANDOM.with(|r| !r.borrow().0.is_empty()),
            started: Instant::now(),
            retired: Vec::new(),
        };
        let _ = window;
        page
    }

    /// Leaving the page: its images leave the GPU atlas.
    pub fn release(&mut self, window: &mut Window) {
        for (_, image) in self.library_images.drain() {
            let _ = window.drop_image(image);
        }
        let images = self
            .retired
            .drain(..)
            .chain(self.poster.take())
            .chain(self.frame.take())
            .chain(self.cards.iter_mut().filter_map(|c| c.cover.take()));
        for image in images {
            let _ = window.drop_image(image);
        }
    }

    /// The banner: the poster (decoded once per session), then the video,
    /// looping, while it is on screen. With reduced motion (Windows' "Show
    /// animations" off, and always on software rendering, where every frame
    /// is drawn on the CPU) the poster stays.
    fn load_banner(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.poster.is_none() {
            let weak = cx.entity().downgrade();
            ui_thread::spawn(
                "recap-poster",
                || {
                    image::load_from_memory(RECAP_POSTER)
                        .map_err(|error| log::warn!(target: "renderer", "recap poster: {error}"))
                        .ok()
                        .map(|image| crate::images::render_image(image.to_rgba8()))
                },
                move |poster, cx| {
                    let Some(poster) = poster else { return };
                    RECAP_STILL.with(|s| *s.borrow_mut() = Some(poster.clone()));
                    let _ = weak.update(cx, |page, cx| {
                        page.poster = Some(poster);
                        cx.notify();
                    });
                },
            );
        }
        if !theme::reduced_motion() {
            self.start_clip(window, cx);
        }
    }

    fn start_clip(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // frames at the drawn width at most (the window's: the hero spans it)
        let width = (f32::from(window.viewport_size().width) * app::scale()).ceil() as u32;
        let weak = cx.entity().downgrade();
        let clip = Clip::start(RECAP_VIDEO.to_vec(), width, move || {
            let weak = weak.clone();
            ui_thread::invoke(move |cx| {
                let _ = weak.update(cx, |_, cx| cx.notify());
            });
        });
        self.clip = Some(Arc::new(clip));
    }

    /// `/catalogue/{category}?take=12&skip=0&downloadSourceIds[]=…`
    fn load_catalogue(
        &mut self,
        category: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.category = category;
        self.loading = true;
        self.request += 1;
        self.started = Instant::now();
        let request = self.request;
        let (api, db) = (app::api(), app::db());
        let weak = cx.entity().downgrade();
        let card_px = (f32::from(window.viewport_size().width) / 2.0 * app::scale()).ceil() as u32;
        ui_thread::spawn(
            "home-catalogue",
            move || {
                // the download sources by createdAt, newest first.
                let sources = crate::pages::catalogue::data::download_sources(&db);
                match fetch_catalogue(&api, category, 12, &sources) {
                    Ok(Value::Array(items)) => items,
                    Ok(other) => {
                        log::warn!(target: "renderer", "Expected an array from /catalogue/{category}, received {other}");
                        Vec::new()
                    }
                    Err(error) => {
                        log::error!(target: "renderer", "catalogue {category}: {error}");
                        Vec::new()
                    }
                }
            },
            move |items, cx| {
                let _ = weak.update(cx, |page, cx| {
                    if page.request != request {
                        return;
                    }
                    let old: Vec<_> = page
                        .cards
                        .iter_mut()
                        .filter_map(|c| c.cover.take())
                        .collect();
                    page.retired.extend(old);
                    page.cards = items.iter().map(CatalogueCard::from_json).collect();
                    page.loading = false;
                    // loading="lazy": all twelve cards are near the viewport.
                    for (index, card) in page.cards.iter().enumerate() {
                        let Some(url) = card.cover_url.clone() else {
                            continue;
                        };
                        let weak = cx.entity().downgrade();
                        crate::images::load_max_width(url, card_px, move |image, cx| {
                            let _ = weak.update(cx, |page, cx| {
                                if page.request == request
                                    && let Some(card) = page.cards.get_mut(index)
                                {
                                    card.cover = Some(image);
                                    cx.notify();
                                } else {
                                    page.retired.push(image);
                                }
                            });
                        });
                    }
                    cx.notify();
                });
            },
        );
    }

    /// A card's hover loads its game's stats, once per card.
    fn load_stats(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(card) = self.cards.get_mut(index) else {
            return;
        };
        if card.stats_requested || card.shop == "custom" {
            return;
        }
        card.stats_requested = true;
        let (shop, object_id) = (card.shop.clone(), card.object_id.clone());
        let (api, db) = (app::api(), app::db());
        let request = self.request;
        let weak = cx.entity().downgrade();
        ui_thread::spawn(
            "game-stats",
            move || home_data::game_stats(&db, &api, &shop, &object_id),
            move |stats, cx| {
                let Some(stats) = stats else { return };
                let _ = weak.update(cx, |page, cx| {
                    if page.request == request
                        && let Some(card) = page.cards.get_mut(index)
                    {
                        card.set_stats(&stats);
                        cx.notify();
                    }
                });
            },
        );
    }

    fn load_random(cx: &mut Context<Self>) {
        let weak = cx.entity().downgrade();
        ui_thread::spawn("steam250", home_data::steam250_list, move |list, cx| {
            let ready = !list.is_empty();
            RANDOM.with(|r| *r.borrow_mut() = (home_data::shuffled(list), 0));
            let _ = weak.update(cx, |page, cx| {
                page.random_ready = ready;
                cx.notify();
            });
        });
    }

    /// The next game of the shuffled list.
    fn surprise(&mut self, cx: &mut Context<Self>) {
        if let Some((object_id, title)) = advance_random() {
            cx.emit(NavEvent::Navigate(format!(
                "/game/steam/{object_id}?title={}&fromRandomizer=1",
                encode(&title)
            )));
        }
    }

    /// button.hero: the Recap banner, which opens hydrarecap.com. `fill`: a
    /// theme's grid gives it its flexible row (what the header and the
    /// cards leave) in place of its own height.
    fn hero(
        &mut self,
        now: Instant,
        tall: bool,
        fill: bool,
        reduced: bool,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        if let Some(clip) = &self.clip
            && let Some(frame) = clip.take_frame()
            && let Some(old) = self
                .frame
                .replace(Arc::new(RenderImage::new(vec![image::Frame::new(frame)])))
        {
            self.retired.push(old);
        }
        // reduced motion: no zoom on hover
        let t = if reduced {
            0.0
        } else {
            self.hero_hover.value(now)
        };
        let media = self.frame.clone().or_else(|| self.poster.clone());
        let clip = self.clip.clone();
        div()
            .id("home-hero")
            .relative()
            .w_full()
            // `max-height: 300px` (400px in a window at least 800px tall)
            .when(!fill, |d| {
                d.max_h(px(if tall {
                    HERO_TALL_MAX_HEIGHT
                } else {
                    HERO_MAX_HEIGHT
                }))
            })
            .flex_none()
            .overflow_hidden()
            .bg(black(1.0))
            .shadow(vec![
                BoxShadow::new(px(0.), px(0.), black(1.0)).blur_radius(px(15.)),
            ])
            // button.hero
            .map(|d| crate::custom_theme::apply::surface(d, crate::custom_theme::slot::HERO, 0.))
            // the theme's side margins (a hero that bleeds past the page's
            // padding: `margin: 0 -16px`); its width then stretches with them
            .map(|mut d| {
                if let Some(m) = crate::custom_theme::with_style(
                    crate::custom_theme::slot::HERO,
                    hydra_theme::State::Normal,
                    |s| s.margin,
                ) {
                    let side = |m: Option<Option<hydra_theme::values::Length>>| match m {
                        Some(Some(hydra_theme::values::Length::Px(v))) => Some(v),
                        _ => None,
                    };
                    let (left, right) = (side(m[3]), side(m[1]));
                    if left.is_some() || right.is_some() {
                        let s = d.style();
                        s.size.width = Some(gpui::Length::Auto);
                        s.margin.left = left.map(|v| gpui::Length::Definite(px(v).into()));
                        s.margin.right = right.map(|v| gpui::Length::Definite(px(v).into()));
                    }
                }
                d
            })
            // the theme's height (`clamp(420px, 60vh, 640px)`)
            .map(|d| {
                crate::custom_theme::apply::boxed(
                    d,
                    crate::custom_theme::slot::HERO,
                    crate::custom_theme::apply::BoxProps {
                        width: false,
                        ..crate::custom_theme::apply::BoxProps::SIZE
                    },
                )
            })
            .when(fill, fill_rest)
            .cursor_pointer()
            .when(!reduced, |d| {
                d.on_hover(cx.listener(|page: &mut HomePage, hovered: &bool, _, cx| {
                    page.hero_hover
                        .set(if *hovered { 1.0 } else { 0.0 }, Instant::now());
                    cx.notify();
                }))
            })
            .on_click(|_, _, _| crate::recap_takeover::open_recap())
            // `aspect-ratio: 3840 / 1240`: the height follows the width, up
            // to the max-height (on the box itself, Taffy narrows the width
            // to keep the ratio under the max-height instead)
            .when(!fill, |d| {
                d.child(div().w_full().aspect_ratio(RECAP_ASPECT))
            })
            // video.hero__media (a theme's opacity: `.hero video { opacity: 0 }`)
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .opacity(crate::custom_theme::apply::shown(
                        crate::custom_theme::slot::HERO_MEDIA,
                    ))
                    .child(
                        canvas(
                            |_, _, _| (),
                            move |bounds, _, window, _| {
                                // on screen (inside the page's viewport): it
                                // plays; scrolled away, it waits
                                if let Some(clip) = &clip
                                    && window.content_mask().bounds.intersects(&bounds)
                                {
                                    clip.seen();
                                }
                                let Some(media) = media else { return };
                                // `transform: scale(1.02)` on hover scales the
                                // video's box about its middle; object-fit
                                // covers that box
                                let fit = cover_fit_at(
                                    scaled(bounds, 1.0 + HERO_HOVER_ZOOM * t),
                                    image_aspect(&media),
                                    POSITION_CENTER,
                                    RECAP_FOCUS_Y,
                                );
                                let _ = window.paint_image(
                                    bounds,
                                    fit,
                                    Default::default(),
                                    0.0,
                                    media,
                                    0,
                                    false,
                                );
                            },
                        )
                        .absolute()
                        .inset_0(),
                    ),
            )
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .border_1()
                    .border_color(theme::border()),
            )
            .into_any_element()
    }

    fn header(&mut self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let current = self.category;
        let hot_hovered = self.hot_hovered;
        let categories = CATEGORIES.iter().enumerate().map(|(index, &category)| {
            let theme = if category == current {
                ButtonTheme::Primary
            } else {
                ButtonTheme::Outline
            };
            // ul.home__buttons-list > li > button.button--{primary|outline}
            let mut b =
                button(("home-category", index), theme).theme_slot(if category == current {
                    crate::custom_theme::slot::HOME_CATEGORY_ACTIVE
                } else {
                    crate::custom_theme::slot::HOME_CATEGORY
                });
            if category == "hot" {
                // the flame: static, animated while hovered (30px at -5, -10)
                let flame = if hot_hovered {
                    gifs::get("flame-animated", 30.)
                } else {
                    gifs::still("images/flame-static.png", 30.)
                };
                b = b.child(icon_wrapper().children(
                    flame.map(|f| img(f).absolute().left(px(-5.)).top(px(-10.)).size(px(30.))),
                ));
            }
            let el = b
                .label(tr(&format!("home.{category}")))
                .on_click(cx.listener(move |page: &mut HomePage, _, window, cx| {
                    if page.category != category {
                        page.load_catalogue(category, window, cx);
                        cx.notify();
                    }
                }));
            if category == "hot" {
                el.on_hover(cx.listener(|page: &mut HomePage, hovered: &bool, _, cx| {
                    page.hot_hovered = *hovered;
                    cx.notify();
                }))
                .into_any_element()
            } else {
                el.into_any_element()
            }
        });
        let stars = gifs::get("stars-animated", 70.);
        // section.home__header > button.button--outline
        let surprise = button("home-surprise", ButtonTheme::Outline)
            .theme_slot(crate::custom_theme::slot::HOME_SURPRISE)
            .disabled(!self.random_ready)
            .child(icon_wrapper().children(
                stars.map(|s| img(s).absolute().left(px(-27.)).top(px(-28.)).size(px(70.))),
            ))
            .label(tr("home.surprise_me"))
            .on_click(cx.listener(|page: &mut HomePage, _, _, cx| page.surprise(cx)));
        // the page's padding around section.home__header, which a theme may
        // turn into a floating bar (a negative margin over the hero)
        let slot = crate::custom_theme::slot::HOME_HEADER;
        // section.home__header: 24px padding, or the theme's padding and
        // margins
        div()
            .relative()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.))
            .p(px(24.))
            .map(|d| crate::custom_theme::apply::surface(d, slot, 0.))
            .map(|d| {
                crate::custom_theme::apply::boxed(
                    d,
                    slot,
                    crate::custom_theme::apply::BoxProps::ROW,
                )
            })
            // ul.home__buttons-list (a theme's `width: 100%; justify-content:
            // center` centers the categories)
            .child({
                let list = crate::custom_theme::slot::HOME_BUTTONS_LIST;
                div()
                    .flex()
                    .gap(px(8.))
                    .map(|d| crate::custom_theme::apply::flex_layout(d, list))
                    .map(|d| {
                        crate::custom_theme::apply::boxed(
                            d,
                            list,
                            crate::custom_theme::apply::BoxProps {
                                width: true,
                                ..crate::custom_theme::apply::BoxProps::ROW
                            },
                        )
                    })
                    .children(categories)
            })
            .child(surprise)
            .into_any_element()
    }

    fn title(&self) -> gpui::AnyElement {
        let flame = (self.category == "hot")
            .then(|| gifs::get("flame-animated", 32.))
            .flatten();
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .px(px(24.))
            .h(px(28.))
            // h2.home__title (a theme may hide it)
            .map(|d| crate::custom_theme::apply::base(d, crate::custom_theme::slot::HOME_TITLE))
            .children(flame.map(|f| {
                // div.home__title-icon
                div()
                    .relative()
                    .size(px(24.))
                    .flex_none()
                    .map(|d| {
                        let slot = crate::custom_theme::slot::HOME_TITLE_ICON;
                        crate::custom_theme::apply::boxed(
                            crate::custom_theme::apply::base(d, slot),
                            slot,
                            crate::custom_theme::apply::BoxProps::SIZE,
                        )
                    })
                    .child(img(f).absolute().left(px(-4.)).top(px(-4.)).size(px(32.)))
            }))
            .child(
                // h2.home__title
                div()
                    .text_size(px(21.))
                    .font_weight(FontWeight::BOLD)
                    .text_color(hex(theme::BODY))
                    .map(|d| {
                        crate::custom_theme::apply::text(d, crate::custom_theme::slot::CONTENT_H2)
                    })
                    .map(|d| {
                        crate::custom_theme::apply::text(d, crate::custom_theme::slot::HOME_TITLE)
                    })
                    .child(tr(&format!("home.{}", self.category))),
            )
            .into_any_element()
    }

    fn grid(&mut self, now: Instant, width: f32, cx: &mut Context<Self>) -> gpui::AnyElement {
        // 2 columns, 3 from 1000px, 4 from 1350px (page-min-width)
        // a theme's section.home__cards grid: its columns and gaps
        let cards_slot = crate::custom_theme::slot::HOME_CARDS;
        let (themed_columns, row_gap, column_gap) = crate::custom_theme::apply::grid(cards_slot);
        let row_gap = row_gap.unwrap_or(16.);
        let column_gap = column_gap.unwrap_or(16.);
        let columns = match themed_columns {
            Some(c) => c.count(width - 48., column_gap),
            None if width >= 1350.0 => 4,
            None if width >= 1000.0 => 3,
            None => 2,
        };
        let no_downloads = tr("game_card.no_downloads");
        let items: Vec<gpui::AnyElement> = if self.loading {
            (0..12)
                .map(|_| {
                    div()
                        .shadow(vec![
                            BoxShadow::new(px(0.), px(0.), black(1.0)).blur_radius(px(15.)),
                        ])
                        .child(skeleton(None, 180., 4., self.started, hex(0x444444)))
                        .into_any_element()
                })
                .collect()
        } else {
            self.cards
                .iter()
                .enumerate()
                .map(|(i, card)| {
                    let route = GameRoute {
                        shop: card.shop.clone(),
                        object_id: card.object_id.clone(),
                        title: card.title.to_string(),
                    };
                    game_card(("home-card", i), card, now, no_downloads.clone())
                        .on_hover(
                            cx.listener(move |page: &mut HomePage, hovered: &bool, _, cx| {
                                if let Some(card) = page.cards.get_mut(i) {
                                    card.hover
                                        .set(if *hovered { 1.0 } else { 0.0 }, Instant::now());
                                    crate::game::prefetch::hovered(
                                        &card.shop,
                                        &card.object_id,
                                        *hovered,
                                    );
                                }
                                if *hovered {
                                    page.load_stats(i, cx);
                                }
                                cx.notify();
                            }),
                        )
                        .on_click(cx.listener(move |_, _, _, cx| {
                            cx.emit(NavEvent::game(route.clone()));
                        }))
                        // a theme's .game-card animation (entrances)
                        .map(|d| {
                            crate::custom_theme::apply::animate(
                                d,
                                crate::custom_theme::slot::GAME_CARD,
                                ("theme-anim-card", i),
                            )
                        })
                })
                .collect()
        };
        // `grid-auto-flow: column`: every card on one row that scrolls
        // sideways, each as wide as the theme's .game-card min-width
        let flow_column =
            crate::custom_theme::with_style(cards_slot, hydra_theme::State::Normal, |s| {
                s.grid_flow_column
            })
            .unwrap_or(false);
        if flow_column {
            let card_w = crate::custom_theme::with_style(
                crate::custom_theme::slot::GAME_CARD,
                hydra_theme::State::Normal,
                |s| match s.min_width.or(s.width) {
                    Some(hydra_theme::values::Length::Px(v)) => Some(v),
                    _ => None,
                },
            )
            .flatten()
            .unwrap_or(DEFAULT_THEME_CARD_WIDTH);
            return div()
                .id("home-cards-row")
                .flex()
                .flex_none()
                .gap(px(column_gap))
                .overflow_x_scroll()
                .px(px(24.))
                .pb(px(24.))
                .map(|d| {
                    crate::custom_theme::apply::boxed(
                        d,
                        cards_slot,
                        crate::custom_theme::apply::BoxProps {
                            padding: true,
                            gap: false,
                            margin: true,
                            width: false,
                            height: false,
                        },
                    )
                })
                .children(
                    items
                        .into_iter()
                        .map(|c| div().flex_none().w(px(card_w)).child(c)),
                )
                .into_any_element();
        }
        let mut rows = Vec::new();
        let mut items = items.into_iter().peekable();
        while items.peek().is_some() {
            let row: Vec<_> = items.by_ref().take(columns).collect();
            let missing = columns - row.len();
            rows.push(
                div()
                    .flex()
                    .gap(px(column_gap))
                    .children(row.into_iter().map(|c| div().flex_1().min_w_0().child(c)))
                    .children((0..missing).map(|_| div().flex_1()))
                    .into_any_element(),
            );
        }
        div()
            .flex()
            .flex_col()
            .gap(px(row_gap))
            .px(px(24.))
            .pb(px(24.))
            .map(|d| {
                crate::custom_theme::apply::boxed(
                    d,
                    cards_slot,
                    // its margins (Hydra's side padding is .home__content's)
                    crate::custom_theme::apply::BoxProps {
                        padding: false,
                        gap: false,
                        margin: true,
                        width: false,
                        height: false,
                    },
                )
            })
            .children(rows)
            .into_any_element()
    }

    fn animating(&self, now: Instant) -> bool {
        self.hero_hover.running(now)
            || self.cards.iter().any(|c| c.hover.running(now))
            || self.loading
    }
}

impl Render for HomePage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.render_library_home(window, cx)
    }
}

impl HomePage {
    fn library_art(&mut self, url: &str, cx: &mut Context<Self>) -> Option<Arc<RenderImage>> {
        if url.is_empty() { return None; }
        if self.library_requested.insert(url.to_owned()) {
            let url = url.to_owned();
            let weak = cx.entity().downgrade();
            app::loader().run(move |http| {
                let source: hydra_media::images::Source = url.clone().into();
                let Some(image) = hydra_media::images::fetch(http, &source)
                    .and_then(|bytes| hydra_media::images::open_bytes(&bytes)) else { return };
                let image = crate::images::render_image(image.thumbnail(1200, 900).to_rgba8());
                ui_thread::invoke(move |cx| {
                    let _ = weak.update(cx, |page, cx| {
                        page.library_images.insert(url, image);
                        cx.notify();
                    });
                });
            });
        }
        self.library_images.get(url).cloned()
    }

    fn render_library_home(&mut self, window: &mut Window, cx: &mut Context<Self>) -> gpui::AnyElement {
        let pl = app::i18n().language().starts_with("pl");
        let sidebar = app::storage_get("sidebarWidth").and_then(|v| v.parse::<f32>().ok()).unwrap_or(260.0).clamp(0.0, 500.0);
        let available = (f32::from(window.viewport_size().width) - sidebar - 48.0).max(300.0);
        let cols = if available >= 750.0 { 6.0 } else { 3.0 };
        let card_width = ((available - (cols - 1.0) * 12.0) / cols).clamp(96.0, 350.0);
        let library = app::library();
        let mut recent: Vec<_> = library.iter().filter(|p| {
            p.game.str("lastTimePlayed").and_then(hydra_core::library::parse_iso_millis).unwrap_or(0) > 0
        }).collect();
        recent.sort_by_key(|p| std::cmp::Reverse(
            p.game.str("lastTimePlayed").and_then(hydra_core::library::parse_iso_millis).unwrap_or(0)));
        let mut added: Vec<_> = library.iter().collect();
        added.sort_by_key(|p| std::cmp::Reverse(
            p.game.str("addedToLibraryAt").and_then(hydra_core::library::parse_iso_millis).unwrap_or(0)));
        let featured = recent.first().copied().or_else(|| added.first().copied());
        let targets: Vec<_> = recent.iter().chain(added.iter()).filter_map(|p| {
            let g = &p.game;
            let (shop, id) = g.catalogue_identity();
            (shop == "steam" && id.bytes().all(|b| b.is_ascii_digit()) && !id.is_empty())
                .then(|| (GameRoute { shop, object_id: id, title: g.title().to_owned() },
                    ["libraryImageUrl", "coverImageUrl"].iter()
                        .find_map(|k| g.str(k)).unwrap_or_default().to_owned()))
        }).fold(Vec::<(GameRoute, String)>::new(), |mut list, item| {
            if list.len() < 12 && !list.iter().any(|(r, _)| r.object_id == item.0.object_id) {
                list.push(item);
            }
            list
        });
        let key = targets.iter().map(|(r, _)| r.object_id.as_str()).collect::<Vec<_>>().join(",");
        let changed = self.news_key != key;
        let due = self.news_checked.is_none_or(|at| at.elapsed() >= std::time::Duration::from_secs(86400));
        if (changed || due) && crate::services::games::running_keys().is_empty() {
            self.news_key = key.clone();
            self.news_checked = Some(Instant::now());
            if changed { self.library_news.clear(); }
            if !targets.is_empty() && crate::services::games::running_keys().is_empty() {
                let weak = cx.entity().downgrade();
                std::thread::spawn(move || {
                    let client = hydra_store::http_client();
                    let mut entries = Vec::new();
                    for (route, art) in targets {
                        if !crate::services::games::running_keys().is_empty() { break; }
                        let Ok(feed) = hydra_core::krysta_patches::fetch_news(&client, &route.object_id) else { continue };
                        for item in feed.into_iter().take(3) {
                            entries.push((route.clone(), item.id, item.title, item.published, item.image.unwrap_or_else(|| art.clone())));
                        }
                    }
                    entries.sort_by_key(|entry| std::cmp::Reverse(entry.3));
                    entries.truncate(24);
                    ui_thread::invoke(move |cx| {
                        let _ = weak.update(cx, |page, cx| {
                            if page.news_key == key { page.library_news = entries; cx.notify(); }
                        });
                    });
                });
            }
        }

        let mut content = div().w_full().p(px(20.)).flex().flex_col().gap(px(18.))
            .child(div().flex().items_center().justify_between()
                .child(div().text_size(px(28.)).font_weight(FontWeight::BOLD)
                    .child(if pl { "Moja biblioteka" } else { "My library" }))
                .child(button("home-open-library", ButtonTheme::Outline)
                    .label(if pl { "Otwórz bibliotekę" } else { "Open library" })
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(NavEvent::Navigate("/library".into()))))));
        let news = self.library_news.clone();
        content = content.child(div().flex().items_center().justify_between()
            .child(div().text_size(px(21.)).font_weight(FontWeight::BOLD)
                .child(if pl { "Co nowego w grach" } else { "What's new in games" }))
            .child(button("home-refresh-news", ButtonTheme::Outline)
                .label(if pl { "Odśwież" } else { "Refresh" })
                .on_click(cx.listener(|page, _, _, cx| { page.news_checked = None; cx.notify(); }))));
        if news.is_empty() {
            content = content.child(div().text_size(px(13.)).child(if pl { "Brak dostępnych aktualizacji gier." } else { "No game updates available." }));
        } else {
            let mut rail = div().id("home-news-rail").w_full().min_w_0().flex().gap(px(14.)).overflow_x_scroll();
            for (route, news_id, title, date, art) in news {
                let date = chrono::DateTime::from_timestamp(date, 0).map(|d| d.format("%d.%m.%Y").to_string()).unwrap_or_default();
                let image = self.library_art(&art, cx);
                let game_title = route.title.clone();
                let url = format!("https://steamcommunity.com/games/{}/announcements/detail/{news_id}", route.object_id);
                rail = rail.child(div().id(gpui::SharedString::from(format!("home-news-{}-{news_id}", route.object_id)))
                    .w(px(250.)).flex_none().cursor_pointer().flex().flex_col().gap(px(5.))
                    .on_click(move |_, _, _| crate::services::checkout::open_external(&url))
                    .child(div().text_size(px(12.)).child(date))
                    .child(div().h(px(141.)).rounded(px(5.)).overflow_hidden().bg(hex(theme::BACKGROUND))
                        .when_some(image, |d, image| d.child(img(image).size_full().object_fit(gpui::ObjectFit::Cover))))
                    .child(div().font_weight(FontWeight::BOLD).child(title))
                    .child(div().text_size(px(12.)).child(game_title)));
            }
            content = content.child(rail);
        }
        if let Some(game) = featured {
            let g = &game.game;
            let (shop, id) = g.catalogue_identity();
            let route = GameRoute { shop, object_id: id, title: g.title().to_owned() };
            let artwork = ["customHeroImageUrl", "libraryHeroImageUrl", "libraryImageUrl", "coverImageUrl"]
                .iter().find_map(|k| g.str(k).filter(|s| !s.is_empty())).unwrap_or_default();
            let image = self.library_art(artwork, cx);
            let detail = route.clone();
            let play = (g.shop().to_owned(), g.object_id().to_owned());
            content = content.child(div().relative().h(px(350.)).w_full().overflow_hidden()
                .rounded(px(10.)).bg(hex(theme::BACKGROUND))
                .when_some(image, |d, image| d.child(img(image).absolute().size_full().object_fit(gpui::ObjectFit::Cover)))
                .child(div().absolute().size_full().bg(gpui::linear_gradient(90.0, gpui::linear_color_stop(black(0.85), 0.0), gpui::linear_color_stop(black(0.15), 1.0))))
                .child(div().absolute().bottom(px(0.)).left(px(0.)).right(px(0.))
                    .p(px(28.)).flex().flex_col().gap(px(10.))
                    .child(div().text_color(hex(0x24d5bc)).child(if recent.is_empty() {
                        if pl { "Ostatnio dodane" } else { "Recently added" }
                    } else if pl { "Wróć do gry" } else { "Continue playing" }))
                    .child(div().text_size(px(34.)).font_weight(FontWeight::BOLD).child(g.title().to_owned()))
                    .child(div().flex().gap(px(8.))
                        .when(g.is_playable(), |d| d.child(button("home-play", ButtonTheme::Primary)
                            .label(if pl { "Graj" } else { "Play" })
                            .on_click(move |_, _, cx| crate::services::games::play(&play.0, &play.1, cx))))
                        .child(button("home-view-game", ButtonTheme::Outline)
                            .label(if pl { "Zobacz grę" } else { "View game" })
                            .on_click(cx.listener(move |_, _, _, cx| cx.emit(NavEvent::game(detail.clone()))))))));
        }
        for (title, games) in [
            (if pl { "Ostatnio uruchamiane" } else { "Recently played" }, &recent),
            (if pl { "Ostatnio dodane" } else { "Recently added" }, &added),
        ] {
            if games.is_empty() { continue; }
            content = content.child(div().text_size(px(21.)).font_weight(FontWeight::BOLD).child(title));
            let mut cards = div().w_full().min_w_0().flex().flex_wrap().gap(px(12.));
            for game in games.iter().take(6) {
                let g = &game.game;
                let (shop, object_id) = g.catalogue_identity();
                let route = GameRoute { shop, object_id, title: g.title().to_owned() };
                let url = ["customLibraryImageUrl", "libraryImageUrl", "coverImageUrl"]
                    .iter().find_map(|k| g.str(k).filter(|s| !s.is_empty())).unwrap_or_default();
                let image = self.library_art(url, cx);
                cards = cards.child(div().id(gpui::SharedString::from(format!("{title}-{}", g.identity_key()))).cursor_pointer().flex_none().w(px(card_width)).flex().flex_col().gap(px(6.))
                    .on_click(cx.listener(move |_, _, _, cx| cx.emit(NavEvent::game(route.clone()))))
                    .child(div().h(px(card_width * 1.5)).w_full().rounded(px(6.)).overflow_hidden().bg(hex(theme::BACKGROUND))
                        .when_some(image, |d, image| d.child(img(image).size_full().object_fit(gpui::ObjectFit::Cover))))
                    .child(div().text_size(px(13.)).child(g.title().to_owned())));
            }
            content = content.child(cards);
        }
        let mut collections = crate::services::collections::entity(cx)
            .map(|c| c.read(cx).items.clone()).unwrap_or_default();
        if library.iter().any(|g| g.game.flag("favorite")) {
            collections.insert(0, (crate::data::FAVORITES_COLLECTION_ID.to_owned(), if pl { "Ulubione" } else { "Favorites" }.to_owned()));
        }
        if !collections.is_empty() {
            content = content.child(div().text_size(px(21.)).font_weight(FontWeight::BOLD)
                .child(if pl { "Twoje kolekcje" } else { "Your collections" }));
            let mut cards = div().flex().flex_wrap().gap(px(10.));
            for (id, name) in collections {
                let count = if id == crate::data::FAVORITES_COLLECTION_ID { library.iter().filter(|g| g.game.flag("favorite")).count() } else { library.iter().filter(|g| g.game.collection_ids().iter().any(|c| *c == id)).count() };
                let path = format!("/library?collection={}", crate::nav::encode(&id));
                cards = cards.child(div().id(gpui::SharedString::from(format!("home-collection-{id}")))
                    .px(px(12.)).py(px(8.)).rounded(px(6.)).border_1().border_color(theme::border()).flex().items_center().gap(px(8.))
                    .cursor_pointer().hover(|s| s.bg(hex(theme::DARK_BACKGROUND)))
                    .on_click(cx.listener(move |_, _, _, cx| cx.emit(NavEvent::Navigate(path.clone()))))
                    .child(div().font_weight(FontWeight::BOLD).child(name))
                    .child(div().text_size(px(12.)).child(format!("{count}"))));
            }
            content = content.child(cards);
        }
        let body = self.scroll.render(Instant::now(), window, content);
        div().id("krysta-home").size_full().bg(hex(theme::BACKGROUND))
            .on_scroll_wheel(cx.listener(|page, ev, _, cx| {
                if page.scroll.wheel(ev) { cx.notify(); }
            })).child(body).into_any_element()
    }
}

/// The rest of a column's height (a fill layout's `1fr` row): the box
/// grows and shrinks to it, its own height set aside.
fn fill_rest<E: Styled>(mut el: E) -> E {
    el.style().size.height = None;
    el.flex_1().min_h_0()
}

/// div.home__icon-wrapper: the 16px box a category button's flame or the
/// Surprise button's stars sit in.
fn icon_wrapper() -> gpui::Div {
    let slot = crate::custom_theme::slot::HOME_ICON_WRAPPER;
    crate::custom_theme::apply::boxed(
        crate::custom_theme::apply::base(div().relative().size(px(16.)).flex_none(), slot),
        slot,
        crate::custom_theme::apply::BoxProps::SIZE,
    )
}

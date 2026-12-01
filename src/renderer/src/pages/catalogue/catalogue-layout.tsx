import { type MouseEvent, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { NavLink, Outlet, useMatch, useNavigate } from "react-router-dom";
import { ChevronDownIcon } from "@primer/octicons-react";
import {
  setHeaderTitle,
} from "@renderer/features";
import { useAppDispatch, useAppSelector } from "@renderer/hooks";
import { CatalogueCategoriesMenu } from "./catalogue-categories-menu";
import { CatalogueStoreSearch } from "./catalogue-store-search";
import { CatalogueWishlistProvider } from "./catalogue-wishlist";
import "./catalogue-discover.scss";

export function CatalogueLayout() {
  const { t, i18n } = useTranslation(["home", "sidebar"]);
  const pl = i18n.language.startsWith("pl");
  const playing = useAppSelector(state => Boolean(state.gameRunning.gameRunning));
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const isSearch = Boolean(useMatch("/catalogue/search"));

  useEffect(() => {
    dispatch(setHeaderTitle(t("catalogue", { ns: "sidebar" })));
  }, [dispatch, t]);

  const browse = (view = "all", tag?: number) => {
    const params = new URLSearchParams({ view });
    if (tag) params.set("tag", String(tag));
    navigate("/catalogue?" + params.toString());
  };

  const closeMenu = (event: MouseEvent<HTMLAnchorElement>) =>
    event.currentTarget.closest("details")?.removeAttribute("open");

  if (playing) return <div className="catalogue-layout"><section className="catalogue-discover steam-live"><div className="catalogue-store-width steam-live__featured" role="status">{pl ? "Katalog wstrzymany na czas gry. Wznowi się automatycznie po jej zakończeniu." : "Catalogue paused during gameplay. It will resume automatically when the game closes."}</div></section></div>;

  return (
    <div className="catalogue-layout">
      {!isSearch && (
        <div className="catalogue-layout__toolbar">
          <div className="catalogue-layout__toolbar-inner">
            <nav
              className="catalogue-layout__tabs"
              aria-label={t("catalogue", { ns: "sidebar" })}
            >
              <details>
                <summary>
                  {t("store_browse")} <ChevronDownIcon size={12} />
                </summary>
                <div className="catalogue-layout__menu">
                  <NavLink onClick={closeMenu} end to="/catalogue">
                    {t("catalogue_discover")}
                  </NavLink>
                  <button type="button" onClick={() => browse()}>
                    {t("store_all_games", { ns: "catalogue" })}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      browse("new")
                    }
                  >
                    {t("catalogue_new")}
                  </button>
                  <NavLink onClick={closeMenu} to="/catalogue?view=top">
                    {t("catalogue_top")}
                  </NavLink>
                  <NavLink onClick={closeMenu} to="/catalogue?view=upcoming">
                    {t("catalogue_upcoming")}
                  </NavLink>
                  <NavLink onClick={closeMenu} to="/catalogue?view=all">
                    {t("store_search", { ns: "catalogue" })}
                  </NavLink>
                  <NavLink onClick={closeMenu} to="/catalogue?view=played">
                    {t("catalogue_most_played", { defaultValue: pl ? "Najczęściej grane" : "Most played" })}
                  </NavLink>
                  <NavLink onClick={closeMenu} to="/catalogue?view=rated">
                    {t("catalogue_top_rated", { defaultValue: pl ? "Najlepiej oceniane" : "Top rated" })}
                  </NavLink>
                  <NavLink onClick={closeMenu} to="/catalogue/search">
                    {t("advanced_search", { defaultValue: pl ? "Wyszukiwanie zaawansowane" : "Advanced search" })}
                  </NavLink>
                  <NavLink onClick={closeMenu} to="/catalogue/releases">
                    {t("catalogue_calendar")}
                  </NavLink>
                </div>
              </details>
              <details>
                <summary>
                  {t("store_recommendations")} <ChevronDownIcon size={12} />
                </summary>
                <div className="catalogue-layout__menu">
                  <NavLink onClick={closeMenu} end to="/catalogue">
                    {t("store_featured")}
                  </NavLink>
                  <NavLink onClick={closeMenu} to="/catalogue?view=top">
                    {t("catalogue_top")}
                  </NavLink>
                  <NavLink onClick={closeMenu} to="/catalogue/wishlist">
                    {t("catalogue_wishlist")}
                  </NavLink>
                </div>
              </details>
              <CatalogueCategoriesMenu
                onChooseTag={(tag) => browse("all", tag)}
              />
            </nav>
            <CatalogueStoreSearch />
          </div>
        </div>
      )}
      <CatalogueWishlistProvider>
        <Outlet />
      </CatalogueWishlistProvider>
    </div>
  );
}

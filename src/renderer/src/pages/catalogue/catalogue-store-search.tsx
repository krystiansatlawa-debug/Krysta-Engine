import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useMatch, useNavigate, useSearchParams } from "react-router-dom";
import { SearchIcon } from "@primer/octicons-react";

import { setFilters } from "@renderer/features";
import { buildGameDetailsPath } from "@renderer/helpers";
import {
  useAppDispatch,
  useAppSelector,
  useSearchSuggestions,
} from "@renderer/hooks";

export function CatalogueStoreSearch({
  inline = false,
}: Readonly<{ inline?: boolean }>) {
  const { t } = useTranslation("catalogue");
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const isResults = Boolean(useMatch("/catalogue/search"));
  const [params] = useSearchParams();
  const liveTerm = params.get("term") ?? "";
  const { title, mode } = useAppSelector(
    ({ catalogueSearch }) => ({
      title: catalogueSearch.filters.title,
      mode: catalogueSearch.mode,
    }),
    (previous, next) =>
      previous.title === next.title && previous.mode === next.mode
  );

  const [query, setQuery] = useState(isResults ? title : liveTerm);
  const [open, setOpen] = useState(false);
  const { suggestions } = useSearchSuggestions(
    query.trim(),
    false,
    open,
    isResults && mode === "classics" ? "launchbox" : "steam"
  );

  useEffect(() => {
    setQuery(isResults ? title : liveTerm);
    setOpen(false);
  }, [isResults, title, liveTerm]);

  return (
    <form
      className={
        inline
          ? "catalogue-store-search catalogue-store-search--inline"
          : "catalogue-store-search"
      }
      role="search"
      aria-label={t("store_search")}
      onSubmit={(event) => {
        event.preventDefault();
        setOpen(false);
        if (!isResults) {
          navigate("/catalogue?" + new URLSearchParams({view: "all", term: query.trim().slice(0,200)}).toString());
          return;
        }
        dispatch(setFilters({ title: query.trim() }));
        navigate("/catalogue/search");
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <input
        type="search"
        aria-label={t("store_search")}
        placeholder={t("store_search_placeholder")}
        value={query}
        maxLength={255}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            setOpen(false);
          }
        }}
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
        }}
      />
      <button
        type="submit"
        aria-label={t("store_search")}
        title={t("store_search")}
      >
        {inline ? t("store_submit_search") : <SearchIcon />}
      </button>
      {open && suggestions.length > 0 && (
        <ul
          className="catalogue-store-search__suggestions"
          aria-label={t("store_suggestions")}
        >
          {suggestions.map((game) => (
            <li key={`${game.shop}:${game.objectId}`}>
              <Link
                to={buildGameDetailsPath(game)}
                onClick={() => setOpen(false)}
              >
                {game.iconUrl && (
                  <img src={game.iconUrl} alt="" width={32} height={32} />
                )}
                {game.title}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}

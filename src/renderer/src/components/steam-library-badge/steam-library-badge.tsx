import EpicLogo from "@renderer/assets/epic-integration-logo.svg?react";
import { useId } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Tooltip } from "react-tooltip";

import SteamLogo from "@renderer/assets/bi-steam.svg?react";

import "./steam-library-badge.scss";

interface SteamIconProps {
  size?: number;
  className?: string;
}

export function SteamIcon({ size = 14, className }: SteamIconProps) {
  return (
    <SteamLogo
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
    />
  );
}

interface SteamLibraryBadgeProps {
  source?: "steam" | "epic" | "ubisoft" | "rockstar";
  availableShops?: readonly string[];
  hasActiveSteamImport?: boolean;
  hasActiveEpicImport?: boolean;
  variant?: "cover" | "large" | "sidebar";
  className?: string;
}

export function SteamLibraryBadge({
  variant = "cover",
  source = "steam",
  hasActiveSteamImport = false,
  hasActiveEpicImport = false,
  className,
}: SteamLibraryBadgeProps) {
  const { t } = useTranslation("library");
  const tooltipId = useId();
  const hasBothImports = hasActiveSteamImport && hasActiveEpicImport;
  const badgeSource = hasActiveSteamImport
    ? "steam"
    : hasActiveEpicImport
      ? "epic"
      : source;
  let labelKey: string;
  if (hasActiveSteamImport && hasActiveEpicImport) {
    labelKey = "imported_from_steam_and_epic";
  } else if (hasActiveSteamImport) {
    labelKey = "imported_from_steam";
  } else if (hasActiveEpicImport) {
    labelKey = "imported_from_epic";
  } else {
    labelKey =
      badgeSource === "epic" ? "imported_from_epic" : "imported_from_steam";
  }
  const label = badgeSource === "ubisoft" ? "Ubisoft Connect" : badgeSource === "rockstar" ? "Rockstar Games" : t(labelKey);
  const nativeIconSize = variant === "sidebar" ? 8 : variant === "large" ? 13 : 12;
  const classes = [
    "steam-library-badge",
    `steam-library-badge--${variant}`,
    hasBothImports && "steam-library-badge--multiple",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <span
        className={classes}
        data-tooltip-id={tooltipId}
        data-tooltip-content={label}
        aria-label={label}
        role="img"
      >
        {badgeSource === "rockstar" ? (
          <svg viewBox="0 0 24 24" width={nativeIconSize} height={nativeIconSize} aria-hidden="true" fill="currentColor">
            <path d="M2 3h8.8c4.2 0 6.2 2.2 6.2 5.2 0 2.3-1.3 4.1-3.3 5L18 21h-5.3L8.7 14H6.5v7H2V3zm4.5 4v3h4c1.3 0 1.9-.5 1.9-1.5S11.8 7 10.5 7h-4z"/>
            <path d="m19.2 13.2 1.1 3.2h3.4l-2.7 2 1.1 3.2-2.9-1.9-2.7 1.9 1-3.2-2.7-2h3.4z"/>
          </svg>
        ) : badgeSource === "ubisoft" ? (
          <svg
            viewBox="0 0 24 24"
            width={nativeIconSize}
            height={nativeIconSize}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M4 8c9-10 21 3 11 10-6 4-13-4-7-8 4-3 9 2 5 5" />
          </svg>
        ) : badgeSource === "epic" ? (
          <EpicLogo
            width={variant === "sidebar" ? 8 : 13}
            height={variant === "sidebar" ? 8 : 13}
            aria-hidden="true"
          />
        ) : (
          <SteamIcon
            size={variant === "sidebar" ? 8 : variant === "large" ? 13 : 12}
          />
        )}
        {hasBothImports && (
          <span className="steam-library-badge__additional" aria-hidden="true">
            +
          </span>
        )}
      </span>
      {createPortal(
        <Tooltip
          id={tooltipId}
          place="top"
          positionStrategy="fixed"
          style={{ zIndex: 9999 }}
        />,
        document.body
      )}
    </>
  );
}

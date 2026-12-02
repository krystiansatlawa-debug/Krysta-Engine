import { setHeaderTitle } from "@renderer/features";
import { useAppDispatch, useUserDetails } from "@renderer/hooks";
import type { ComparedAchievements, GameShop } from "@types";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  GameDetailsContextConsumer,
  GameDetailsContextProvider,
} from "@renderer/context";
import { SkeletonTheme } from "react-loading-skeleton";
import { AchievementsSkeleton } from "./achievements-skeleton";
import { AchievementsContent } from "./achievements-content";
import { useTranslation } from "react-i18next";
import { Button } from "@renderer/components";

export default function Achievements() {
  const [searchParams] = useSearchParams();
  const { i18n } = useTranslation("achievement");
  const pl = i18n.language.startsWith("pl");
  const objectId = searchParams.get("objectId");
  const shop = searchParams.get("shop");
  const title = searchParams.get("title");
  const userId = searchParams.get("userId");

  const { userDetails } = useUserDetails();

  const [comparedAchievements, setComparedAchievements] =
    useState<ComparedAchievements | null>(null);
  const [isComparing, setIsComparing] = useState(false);

  const dispatch = useAppDispatch();

  useEffect(() => {
    if (title) {
      dispatch(setHeaderTitle(title));
    }
  }, [dispatch, title]);

  useEffect(() => {
    setComparedAchievements(null);
    setIsComparing(false);

    if (userDetails?.id == userId) {
      return;
    }

    if (objectId && shop && userId) {
      window.electron
        .getComparedUnlockedAchievements(objectId, shop as GameShop, userId)
        .then(setComparedAchievements);
    }
  }, [objectId, shop, userDetails?.id, userId]);

  const otherUserId = userDetails?.id === userId ? null : userId;

  const otherUser = useMemo(() => {
    if (!otherUserId || !comparedAchievements) return null;

    return {
      id: otherUserId,
      displayName: comparedAchievements.target.displayName,
      profileImageUrl: comparedAchievements.target.profileImageUrl,
      totalAchievementCount: comparedAchievements.target.totalAchievementCount,
      unlockedAchievementCount:
        comparedAchievements.target.unlockedAchievementCount,
    };
  }, [otherUserId, comparedAchievements]);

  return (
    <GameDetailsContextProvider
      gameTitle={title!}
      shop={shop as GameShop}
      objectId={objectId!}
      lockAchievementIdentity
    >
      <GameDetailsContextConsumer>
        {({ isLoading, achievements, achievementsRefreshFailed, achievementsRefreshing, refreshAchievements }) => {
          const showSkeleton =
            isLoading ||
            achievements === null ||
            (otherUserId && comparedAchievements === null);

          return (
            <SkeletonTheme baseColor="#1c1c1c" highlightColor="#444">
              {achievements === null && achievementsRefreshFailed && !otherUserId ? (
                <div role="alert" style={{ padding: 24 }}>
                  <p>{pl ? "Nie udało się odczytać osiągnięć. Sprawdź połączenie konta." : "Could not read achievements. Check the account connection."}</p>
                  <Button theme="outline" disabled={achievementsRefreshing} onClick={() => void refreshAchievements()}>{pl ? "Ponów synchronizację" : "Retry sync"}</Button>
                </div>
              ) : showSkeleton ? (
                <AchievementsSkeleton />
              ) : (
                <AchievementsContent
                  otherUser={otherUser}
                  comparedAchievements={comparedAchievements!}
                  isComparing={isComparing}
                  onComparingChange={setIsComparing}
                />
              )}
            </SkeletonTheme>
          );
        }}
      </GameDetailsContextConsumer>
    </GameDetailsContextProvider>
  );
}

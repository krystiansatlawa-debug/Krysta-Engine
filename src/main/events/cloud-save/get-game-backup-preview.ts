import { registerEvent } from "../register-event";
import type { GameShop } from "@types";
import { Ludusavi, Wine } from "@main/services";
import { gamesSublevel, levelKeys } from "@main/level";

const getGameBackupPreview = async (
  _event: Electron.IpcMainInvokeEvent,
  objectId: string,
  shop: GameShop
) => {
  const game = await gamesSublevel.get(levelKeys.game(shop, objectId));

  const signal = AbortSignal.timeout(90000);
  const title = game?.title || objectId;
  const canonical = await Ludusavi.findTitle(shop, title, objectId, signal).catch(() => null);
  return Ludusavi.getBackupPreview(
    shop,
    canonical || title,
    Wine.getEffectivePrefixPath(game?.winePrefixPath, objectId),
    signal
  );
};

registerEvent("getGameBackupPreview", getGameBackupPreview);

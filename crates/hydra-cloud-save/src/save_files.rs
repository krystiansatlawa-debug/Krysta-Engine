//! A game's save files on this machine, for the save stats parsers
//! (`hydra-save-stats`): the files a cloud snapshot of the game would hold,
//! named the way the snapshot names them (the rule's raw path and the path
//! below it), with their size and modification time. It needs no
//! subscription, and no file is read or hashed: the parsers read what they
//! need themselves. Custom save paths bound for cloud saves are not included.
//!
//! A file under a `<storeUserId>` folder also carries that store user (the
//! Steam `userdata` folder name, or the SteamID64), because some games derive
//! their save key from it. It is a decryption input for the parsers only.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::UNIX_EPOCH;

use serde_json::Value;

use crate::cloud_save::pipeline::{discover_local_save_files, BuildLocalGameSnapshotPipelineInput};
use crate::context;
use crate::ctx::Ctx;
use crate::error::Result;
use crate::model::GameId;

pub struct LocalSaveFile {
    pub raw_path: String,
    pub relative_path: String,
    pub absolute_path: PathBuf,
    pub size: u64,
    pub modified_at_ms: Option<i64>,
    pub store_user_id: Option<String>,
}

pub fn local_save_files(ctx: &Ctx, game: &GameId) -> Result<Vec<LocalSaveFile>> {
    local_save_files_with_source(ctx, game, None, &ctx.user_data)
}

pub fn local_save_files_with_source(ctx: &Ctx, game: &GameId, source_url: Option<String>, cache_dir: &std::path::Path) -> Result<Vec<LocalSaveFile>> {
    let context = context::game_context(ctx, game, None)?;
    let record_text = |key: &str| {
        context
            .game
            .as_ref()
            .and_then(|record| record.get(key))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let path_context = &context.path_context;
    let (variants, files) = crate::block_on(discover_local_save_files(
        BuildLocalGameSnapshotPipelineInput {
            shop: game.shop.clone(),
            object_id: game.object_id.clone(),
            title: record_text("title"),
            remote_id: record_text("remoteId"),
            user_data_path: cache_dir.to_string_lossy().into_owned(),
            source_url,
            platform: path_context.platform.clone(),
            home_dir: path_context.home_dir.clone(),
            documents_dir: path_context.documents_dir.clone(),
            app_data_dir: path_context.app_data_dir.clone(),
            executable_path: path_context.executable_path.clone(),
            wine_prefix_path: path_context.wine_prefix_path.clone(),
            steam_path: path_context.steam_path.clone(),
            environment_id: context.environment_id.clone(),
            hash_cache: Vec::new(),
            extra_rules: None,
            recompilation_rules: crate::recompilation::save_rules(path_context, path_context.executable_path.as_deref()),
        },
    ))?;
    let store_users: HashMap<String, String> = variants
        .into_iter()
        .filter_map(|variant| {
            let user = variant.concrete_folder_id.or(variant.steam_id64)?;
            Some((variant.variant_id, user))
        })
        .collect();
    files
        .into_iter()
        .map(|file| {
            // A failed stat must not make an incomplete scan appear empty.
            let metadata = std::fs::metadata(&file.absolute_path)
                .map_err(|e|crate::error::Error::new(format!("Save file unavailable: {e}")))?;
            if !metadata.is_file() {
                return Err(crate::error::Error::new("Discovered save is not a file"));
            }
            let modified_at_ms = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok());
            Ok(LocalSaveFile {
                raw_path: file.raw_path,
                relative_path: file.relative_path,
                absolute_path: PathBuf::from(file.absolute_path),
                size: metadata.len(),
                modified_at_ms,
                store_user_id: store_users.get(&file.variant_id).cloned(),
            })
        })
        .collect()
}

/// Resolve only current, approved directory rules, including those whose
/// destination has no saves yet. Never use a path supplied by a snapshot.
pub(crate) fn restore_directory_rules(
    ctx:&Ctx, game:&GameId, source_url:Option<String>, cache_dir:&std::path::Path,
)->Result<Vec<crate::cloud_save::path_resolution::ResolvedCloudSaveRule>>{
    use crate::cloud_save::{manifest::{get_save_rules_for_game,GetSaveRulesForGameInput},
        path_resolution::{resolve_save_rules,ResolveSaveRulesInput}};
    let context=context::game_context(ctx,game,None)?;
    let record_text=|key:&str|context.game.as_ref().and_then(|r|r.get(key))
        .and_then(Value::as_str).map(str::to_string);
    let p=&context.path_context;
    let rules=crate::block_on(get_save_rules_for_game(GetSaveRulesForGameInput{
        shop:game.shop.clone(),object_id:game.object_id.clone(),
        title:record_text("title"),remote_id:record_text("remoteId"),
        user_data_path:cache_dir.to_string_lossy().into_owned(),source_url,
        recompilation_rules:crate::recompilation::save_rules(p,p.executable_path.as_deref()),
    }))?;
    let rules=rules.rules.into_iter().filter(|r|r.preferred_path.is_none()
        &&!r.raw_path.contains("<storeUserId>")
        &&r.raw_path.starts_with('<')
        &&(r.kind=="dir"||(r.kind=="file"&&r.raw_path.contains(['*','?','[','{'])))).collect();
    Ok(resolve_save_rules(ResolveSaveRulesInput{
        shop:game.shop.clone(),object_id:game.object_id.clone(),
        platform:p.platform.clone(),home_dir:p.home_dir.clone(),
        documents_dir:p.documents_dir.clone(),app_data_dir:p.app_data_dir.clone(),
        executable_path:p.executable_path.clone(),wine_prefix_path:p.wine_prefix_path.clone(),
        steam_path:p.steam_path.clone(),rules,
    })?)
}

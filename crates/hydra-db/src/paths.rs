//! Separate legacy Krysta and native Krysta data folders.

use std::path::PathBuf;

/// Find only Krysta's old Electron database by default. Explicit overrides
/// permit a user-selected source; an ordinary Hydra installation is not imported.
pub fn electron_user_data() -> Option<PathBuf> {
    electron_user_data_for("hydra-db")
}

pub fn electron_user_data_for(db_name: &str) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("KRYSTA_ELECTRON_USER_DATA")
        .or_else(|| std::env::var_os("HYDRA_ELECTRON_USER_DATA"))
    {
        return Some(PathBuf::from(path));
    }
    let root = platform_config_dir()?;
    find_legacy(&root, db_name, |p| p.is_file())
}

fn find_legacy(
    root: &std::path::Path,
    db_name: &str,
    exists: impl Fn(&std::path::Path) -> bool,
) -> Option<PathBuf> {
    ["Krysta Launcher", "krysta-launcher", "Krysta", "Krysta Engine"]
        .iter()
        .map(|name| root.join(name))
        .find(|dir| exists(&dir.join(db_name).join("CURRENT")))
}

/// Native Krysta uses its own directory, never the existing Electron or Hydra data.
pub fn native_user_data() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("KRYSTA_USER_DATA")
        .or_else(|| std::env::var_os("HYDRA_USER_DATA"))
    {
        return Some(PathBuf::from(path));
    }
    platform_config_dir().map(|dir| dir.join("krysta-launcher-native"))
}

/// `hydra-db`, or `hydra-db-staging` when the API URL says staging.
pub fn database_name(api_url: &str) -> &'static str {
    if api_url.contains("staging") {
        "hydra-db-staging"
    } else {
        "hydra-db"
    }
}

fn platform_config_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn selects_krysta_not_hydra() {
        let root = Path::new("config");
        let hydra = root.join("hydralauncher/hydra-db/CURRENT");
        assert_eq!(find_legacy(root, "hydra-db", |p| p == hydra.as_path()), None);
        let old = root.join("Krysta Launcher/hydra-db/CURRENT");
        assert_eq!(find_legacy(root, "hydra-db", |p| p == old.as_path()), Some(root.join("Krysta Launcher")));
    }

    #[test]
    fn selects_database_matching_environment() {
        let root = Path::new("config");
        let old = root.join("krysta-launcher/hydra-db-staging/CURRENT");
        assert_eq!(find_legacy(root, "hydra-db", |p| p == old.as_path()), None);
        assert_eq!(find_legacy(root, "hydra-db-staging", |p| p == old.as_path()), Some(root.join("krysta-launcher")));
    }
}

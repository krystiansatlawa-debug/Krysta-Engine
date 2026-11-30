// GPL-3.0 adapter for the unmodified upstream scanner.
pub(crate) mod scan;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub(crate) struct FoundGame {
    pub store: String,
    pub id: String,
    pub name: String,
    pub install_path: String,
    pub installed: bool,
    pub store_id: String,
    pub launch_exe: String,
    pub launch_uri: String,
    pub install_uri: String,
    pub uninstall_uri: String,
    pub cover_url: String,
    pub hero_url: String,
    pub description: String,
}

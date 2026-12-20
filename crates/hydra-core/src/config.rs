//! The service URLs and app version, fixed at build time.
//! Runtime environment variables win, so a build can point at staging.

pub fn runtime_or(name: &str, built: &'static str) -> String {
    std::env::var(name).unwrap_or_else(|_| built.to_string())
}

fn service_url(name: &str, built: &'static str, default: &'static str) -> String {
    let value = std::env::var(name).unwrap_or_else(|_| built.to_string());
    if value.trim().is_empty() { default.to_string() } else { value }
}

pub fn api_url() -> String {
    service_url("MAIN_VITE_API_URL", env!("HYDRA_BUILD_MAIN_VITE_API_URL"), "https://api.hydralauncher.gg")
}

pub fn auth_url() -> String {
    service_url("MAIN_VITE_AUTH_URL", env!("HYDRA_BUILD_MAIN_VITE_AUTH_URL"), "https://auth.hydralauncher.gg")
}

pub fn checkout_url() -> String {
    service_url("MAIN_VITE_CHECKOUT_URL", env!("HYDRA_BUILD_MAIN_VITE_CHECKOUT_URL"), "https://checkout.hydralauncher.gg")
}

pub fn app_version() -> &'static str {
    env!("HYDRA_APP_VERSION")
}

/// Staging when the API URL says so.
pub fn is_staging() -> bool {
    api_url().contains("staging")
}

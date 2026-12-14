//! The service URLs, analytics settings and app version, fixed at build time.
//! Runtime environment variables win, so a build can point at staging.

fn runtime_or(name: &str, built: &'static str) -> String {
    std::env::var(name).unwrap_or_else(|_| built.to_string())
}

pub fn api_url() -> String {
    runtime_or("MAIN_VITE_API_URL", env!("HYDRA_BUILD_MAIN_VITE_API_URL"))
}

pub fn auth_url() -> String {
    runtime_or("MAIN_VITE_AUTH_URL", env!("HYDRA_BUILD_MAIN_VITE_AUTH_URL"))
}

pub fn checkout_url() -> String {
    runtime_or(
        "MAIN_VITE_CHECKOUT_URL",
        env!("HYDRA_BUILD_MAIN_VITE_CHECKOUT_URL"),
    )
}

/// PostHog's project token (public: it can only add events). Empty: no analytics.
pub fn posthog_token() -> String {
    runtime_or(
        "HYDRA_POSTHOG_TOKEN",
        env!("HYDRA_BUILD_HYDRA_POSTHOG_TOKEN"),
    )
}

/// The analytics' remote settings file. Empty: no analytics.
pub fn analytics_config_url() -> String {
    runtime_or(
        "HYDRA_ANALYTICS_CONFIG_URL",
        env!("HYDRA_BUILD_HYDRA_ANALYTICS_CONFIG_URL"),
    )
}

pub fn app_version() -> &'static str {
    env!("HYDRA_APP_VERSION")
}

/// Staging when the API URL says so.
pub fn is_staging() -> bool {
    api_url().contains("staging")
}

/// Account linking must never send credentials to an invalid or insecure URL.
fn secure_service_url(value: &str) -> bool {
    reqwest::Url::parse(value.trim()).is_ok_and(|url| {
        url.scheme() == "https" && url.host_str().is_some()
            && url.username().is_empty() && url.password().is_none()
            && url.query().is_none() && url.fragment().is_none()
    })
}

pub fn account_services_configured() -> bool {
    secure_service_url(&api_url()) && secure_service_url(&auth_url())
}

#[cfg(test)]
mod krysta_config_tests {
    use super::*;
    #[test]
    fn only_https_without_credentials() {
        assert!(secure_service_url("https://example.com/api"));
        for url in ["", "http://example.com", "https://user:pass@example.com", "https://example.com/?token=x", "file:///tmp/api"] {
            assert!(!secure_service_url(url), "{url}");
        }
    }
}

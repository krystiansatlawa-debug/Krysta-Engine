#![forbid(unsafe_code)]

pub mod api;
pub mod auth;
pub mod session;
#[cfg(windows)]
pub mod vault;
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
    #[test]
    fn release_version() {
        assert_eq!(super::VERSION, "1.0.77");
    }
}

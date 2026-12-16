use crate::api::HydraClient;
use std::time::{Duration, Instant};

/// In-memory session; credentials are deliberately not persisted in plaintext.
pub struct Session {
    access_token: String,
    refresh_token: String,
    refresh_at: Instant,
}

impl Session {
    pub fn new(access_token: String, refresh_token: String, expires_in: u64) -> Option<Self> {
        if access_token.trim().is_empty() || refresh_token.trim().is_empty() || expires_in == 0 {
            return None;
        }
        let refresh_at = Instant::now().checked_add(Duration::from_secs(expires_in.saturating_sub(300)))?;
        Some(Self { access_token, refresh_token, refresh_at })
    }

    /// Exclusive access prevents overlapping refreshes within this session.
    pub async fn access_token(&mut self, client: &HydraClient) -> Result<&str, Box<dyn std::error::Error + Send + Sync>> {
        if Instant::now() >= self.refresh_at {
            let response = client.refresh_token(&self.refresh_token).await?;
            let refresh_at = Instant::now().checked_add(Duration::from_secs(response.expires_in.saturating_sub(300)))
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "Invalid token expiry"))?;
            self.access_token = response.access_token;
            self.refresh_at = refresh_at;
        }
        Ok(&self.access_token)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_missing_credentials() {
        assert!(Session::new(String::new(), "refresh".into(), 3600).is_none());
    }
    #[test]
    fn accepts_valid_credentials() {
        assert!(Session::new("access".into(), "refresh".into(), 3600).is_some());
    }
}

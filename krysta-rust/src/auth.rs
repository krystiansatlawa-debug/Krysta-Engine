use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;
use crate::session::Session;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginPayload {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
}

/// Decode a payload received from an independently validated login callback.
/// This does not authenticate the callback origin or verify token signatures.
pub fn decode_login_payload(payload: &str) -> Option<Session> {
    if payload.len() > 65536 { return None; }
    let bytes = STANDARD.decode(payload).ok()?;
    let data: LoginPayload = serde_json::from_slice(&bytes).ok()?;
    Session::new(data.access_token, data.refresh_token, data.expires_in)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn valid_payload() {
        let payload = STANDARD.encode(br#"{"accessToken":"access","refreshToken":"refresh","expiresIn":3600}"#);
        assert!(decode_login_payload(&payload).is_some());
    }
    #[test]
    fn invalid_payload() {
        assert!(decode_login_payload("not base64").is_none());
    }
    #[test]
    fn missing_credentials() {
        let payload = STANDARD.encode(br#"{"accessToken":"","refreshToken":"refresh","expiresIn":3600}"#);
        assert!(decode_login_payload(&payload).is_none());
    }
}

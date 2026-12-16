//! Windows Credential Manager storage for the refresh token.
use keyring::{Entry, Error};

const SERVICE: &str = "Krysta Engine";
const ACCOUNT: &str = "hydra-refresh-token";

pub fn store_refresh_token(token: &str) -> Result<(), Error> {
    if token.trim().is_empty() {
        return Err(Error::Invalid("token".into(), "empty credential".into()));
    }
    Entry::new(SERVICE, ACCOUNT)?.set_password(token)
}

pub fn load_refresh_token() -> Result<Option<String>, Error> {
    match Entry::new(SERVICE, ACCOUNT)?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(Error::NoEntry) => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn clear_refresh_token() -> Result<(), Error> {
    match Entry::new(SERVICE, ACCOUNT)?.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(error) => Err(error),
    }
}

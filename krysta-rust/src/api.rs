use std::time::Duration;
use url::Url;

pub const DEFAULT_API: &str = "https://hydra-api-us-east-1.losbroxas.org";

pub struct HydraClient {
    base: Url,
    http: reqwest::Client,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshedToken {
    pub access_token: String,
    pub expires_in: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RefreshRequest<'a> {
    refresh_token: &'a str,
}

impl HydraClient {
    pub async fn refresh_token(&self, refresh_token: &str) -> Result<RefreshedToken, Box<dyn std::error::Error + Send + Sync>> {
        if refresh_token.trim().is_empty() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Missing refresh token").into());
        }
        let url = self.base.join("auth/refresh")?;
        let response: RefreshedToken = self.http.post(url)
            .timeout(Duration::from_secs(20))
            .json(&RefreshRequest { refresh_token })
            .send().await?.error_for_status()?.json().await?;
        if response.access_token.is_empty() || response.expires_in == 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Invalid token response").into());
        }
        Ok(response)
    }

    pub fn new(base: &str) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let base = Url::parse(&format!("{}/", base.trim().trim_end_matches('/')))?;
        if base.scheme() != "https" || base.host_str().is_none() || !base.username().is_empty() || base.password().is_some() || base.query().is_some() || base.fragment().is_some() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid HTTPS API base").into());
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("Krysta/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self { base, http })
    }

    pub async fn get<T: serde::de::DeserializeOwned>(&self, segments: &[&str], token: Option<&str>) -> Result<T, Box<dyn std::error::Error + Send + Sync>> {
        let mut url = self.base.clone();
        {
            let mut path = url.path_segments_mut().map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid base path"))?;
            path.pop_if_empty();
            for segment in segments {
                if segment.is_empty() || *segment == "." || *segment == ".." {
                    return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid path segment").into());
                }
                path.push(segment);
            }
        }
        let mut request = self.http.get(url);
        if let Some(token) = token { request = request.bearer_auth(token); }
        Ok(request.send().await?.error_for_status()?.json().await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_plain_http() {
        assert!(HydraClient::new("http://example.org").is_err());
    }
    #[test]
    fn accepts_default_https() {
        assert!(HydraClient::new(DEFAULT_API).is_ok());
    }
}

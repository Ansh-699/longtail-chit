//! Access to the private rollup: the endpoint answers only to a token it
//! issued for a signed challenge. The flow is the one MagicBlock's SDK
//! uses (`getAuthToken`): `GET {rpc}/auth/challenge?pubkey=`, sign the
//! challenge text, `POST {rpc}/auth/login`, then call `{rpc}?token=`.
//!
//! Unverified against the real endpoint: this has only run against the
//! mock in the tests below.

use anyhow::{anyhow, bail, Context, Result};
use ed25519_dalek::{Signer, SigningKey};
use feed_kit::solana::b58;
use serde_json::{json, Value};

/// A token, and when it stops working (unix seconds) if the server said.
#[derive(Clone, Debug, PartialEq)]
pub struct Token {
    pub token: String,
    pub expires_at: Option<u64>,
}

/// The signing key in `solana-keygen`'s JSON form. feed-kit's `Keypair`
/// signs transactions only; the login needs a signature over a message.
pub fn signing_key(json_text: &str) -> Result<SigningKey> {
    let bytes: Vec<u8> = serde_json::from_str(json_text.trim()).context("keypair JSON")?;
    let bytes: [u8; 64] = bytes
        .try_into()
        .map_err(|_| anyhow!("keypair JSON must hold 64 bytes"))?;
    SigningKey::from_keypair_bytes(&bytes).map_err(|_| anyhow!("keypair bytes are inconsistent"))
}

/// `base` with the token as a query parameter, which is how the private
/// rollup's RPC takes it.
pub fn rpc_url(base: &str, token: &str) -> String {
    let separator = if base.contains('?') { '&' } else { '?' };
    format!("{base}{separator}token={token}")
}

/// Logs `key` in at the private rollup at `base`.
pub async fn login(http: &reqwest::Client, base: &str, key: &SigningKey) -> Result<Token> {
    let base = base.trim_end_matches('/');
    let pubkey = b58(&key.verifying_key().to_bytes());
    let challenge: Value = http
        .get(format!("{base}/auth/challenge"))
        .query(&[("pubkey", &pubkey)])
        .send()
        .await
        .map_err(reqwest::Error::without_url)
        .context("auth/challenge")?
        .error_for_status()
        .map_err(reqwest::Error::without_url)?
        .json()
        .await
        .context("auth/challenge: not JSON")?;
    let challenge = challenge["challenge"]
        .as_str()
        .ok_or_else(|| anyhow!("auth/challenge: no challenge"))?;
    let signature = bs58::encode(key.sign(challenge.as_bytes()).to_bytes()).into_string();
    let response = http
        .post(format!("{base}/auth/login"))
        .json(&json!({"pubkey": pubkey, "challenge": challenge, "signature": signature}))
        .send()
        .await
        .map_err(reqwest::Error::without_url)
        .context("auth/login")?;
    if !response.status().is_success() {
        bail!("auth/login: refused with {}", response.status());
    }
    let body: Value = response.json().await.context("auth/login: not JSON")?;
    let token = body["token"]
        .as_str()
        .filter(|token| !token.is_empty())
        .ok_or_else(|| anyhow!("auth/login: no token"))?;
    Ok(Token {
        token: token.to_string(),
        expires_at: body["expiresAt"].as_u64(),
    })
}

/// True when a token should be replaced: it ends within `margin_s`.
pub fn expiring(token: &Token, now_s: u64, margin_s: u64) -> bool {
    token
        .expires_at
        .is_some_and(|at| at <= now_s.saturating_add(margin_s))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::Query,
        http::StatusCode,
        routing::{get, post},
        Json, Router,
    };
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    use std::collections::HashMap;

    /// A private rollup that issues `token-<pubkey>` for a valid signature
    /// over the challenge it handed out.
    async fn mock() -> String {
        let app = Router::new()
            .route(
                "/auth/challenge",
                get(|Query(query): Query<HashMap<String, String>>| async move {
                    Json(json!({"challenge": format!("sign in {}", query["pubkey"])}))
                }),
            )
            .route(
                "/auth/login",
                post(|Json(body): Json<Value>| async move {
                    let pubkey = body["pubkey"].as_str().unwrap();
                    let key: [u8; 32] =
                        bs58::decode(pubkey).into_vec().unwrap().try_into().unwrap();
                    let signature: [u8; 64] = bs58::decode(body["signature"].as_str().unwrap())
                        .into_vec()
                        .unwrap()
                        .try_into()
                        .unwrap();
                    let challenge = body["challenge"].as_str().unwrap();
                    let valid = challenge == format!("sign in {pubkey}")
                        && VerifyingKey::from_bytes(&key)
                            .unwrap()
                            .verify(challenge.as_bytes(), &Signature::from_bytes(&signature))
                            .is_ok();
                    if valid {
                        (
                            StatusCode::OK,
                            Json(json!({"token": format!("token-{pubkey}"), "expiresAt": 2_000})),
                        )
                    } else {
                        (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "bad signature"})),
                        )
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }

    #[tokio::test]
    async fn a_signed_challenge_gets_a_token() {
        let base = mock().await;
        let key = SigningKey::from_bytes(&[7; 32]);
        let http = reqwest::Client::new();
        let token = login(&http, &format!("{base}/"), &key).await.unwrap();
        let pubkey = b58(&key.verifying_key().to_bytes());
        assert_eq!(
            token,
            Token {
                token: format!("token-{pubkey}"),
                expires_at: Some(2_000)
            }
        );
        assert_eq!(
            rpc_url("https://rollup.example", &token.token),
            format!("https://rollup.example?token=token-{pubkey}")
        );
        assert_eq!(
            rpc_url("https://rollup.example/?a=1", "t"),
            "https://rollup.example/?a=1&token=t"
        );
        assert!(!expiring(&token, 1_000, 600));
        assert!(expiring(&token, 1_400, 600));
        assert!(!expiring(
            &Token {
                token: "t".into(),
                expires_at: None
            },
            u64::MAX,
            600
        ));
    }

    #[tokio::test]
    async fn a_dead_endpoint_is_an_error_without_the_url() {
        let key = SigningKey::from_bytes(&[7; 32]);
        let http = reqwest::Client::new();
        let error = login(&http, "http://127.0.0.1:9/secret-path", &key)
            .await
            .unwrap_err();
        assert!(!format!("{error:#}").contains("secret-path"), "{error:#}");
    }

    #[test]
    fn the_keypair_file_format_is_checked() {
        let key = SigningKey::from_bytes(&[7; 32]);
        let text = serde_json::to_string(&key.to_keypair_bytes().to_vec()).unwrap();
        assert_eq!(signing_key(&text).unwrap().to_bytes(), [7; 32]);
        assert!(signing_key("[1,2,3]").is_err());
        assert!(signing_key("not json").is_err());
        // A public half that does not belong to the secret half.
        let mut wrong = key.to_keypair_bytes().to_vec();
        wrong[40] ^= 1;
        assert!(signing_key(&serde_json::to_string(&wrong).unwrap()).is_err());
    }
}

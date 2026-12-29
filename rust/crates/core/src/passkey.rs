// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

//! Passkeys kept in Safe (ewe-browser's `webauthn.ts` and `passkeys.ts`).
//! The browser's parent process says which origin asks and has checked the
//! RP ID against it (it has the public suffix list); this checks what the
//! page asked for, builds the client data for that origin itself, and checks
//! that Safe's answer is for that RP before it goes back. Safe signs; no
//! private key ever comes here.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::safe;

const CHALLENGE_MAX: usize = 1024;
const CREDENTIAL_ID_MAX: usize = 1023;
const USER_ID_MAX: usize = 64;
const LIST_MAX: usize = 256;
const NAME_MAX: usize = 256;
const FLAG_UP: u8 = 0x01;
const FLAG_AT: u8 = 0x40;

/// A refusal as the page sees it: a DOMException's name and message.
pub type Refused = (&'static str, String);

fn no<T>(name: &'static str, message: &str) -> Result<T, Refused> {
    Err((name, message.to_string()))
}

pub fn refused((name, message): Refused) -> Value {
    json!({ "ok": false, "name": name, "message": message })
}

fn bytes(v: Option<&Value>, max: usize) -> Option<Vec<u8>> {
    let b = URL_SAFE_NO_PAD.decode(v?.as_str()?).ok()?;
    (!b.is_empty() && b.len() <= max).then_some(b)
}

fn b64(b: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(b)
}

fn text(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or("").chars().take(NAME_MAX).collect()
}

/// Is `rp_id` this origin's host or a parent of it, on a secure page? (The
/// browser checked it against the public suffixes too.)
pub fn rp_fits(origin: &str, rp_id: &str) -> bool {
    let Some((scheme, host, _)) = safe::origin_parts(origin) else {
        return false;
    };
    let secure = scheme == "https" || host == "localhost";
    let name = !rp_id.is_empty() && rp_id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-'));
    secure && name && (host == rp_id || host.ends_with(&format!(".{rp_id}")))
}

/// The credential ids of a list of descriptors.
fn ids(v: Option<&Value>) -> Result<Vec<String>, Refused> {
    let Some(list) = v.filter(|v| !v.is_null()) else {
        return Ok(vec![]);
    };
    let Some(list) = list.as_array() else {
        return no("TypeError", "The list of credentials is not valid.");
    };
    let mut out = vec![];
    for d in list.iter().take(LIST_MAX) {
        if d.get("type").and_then(Value::as_str).is_some_and(|t| t != "public-key") {
            continue;
        }
        match bytes(d.get("id"), CREDENTIAL_ID_MAX) {
            Some(b) => out.push(b64(&b)),
            None => return no("TypeError", "A credential id is not valid."),
        }
    }
    Ok(out)
}

/// What a sign-in may use: `allowCredentials`.
pub fn allowed(options: &Value) -> Result<Vec<String>, Refused> {
    ids(options.get("allowCredentials"))
}

fn client_data(kind: &str, options: &Value, origin: &str) -> Result<String, Refused> {
    let Some(challenge) = bytes(options.get("challenge"), CHALLENGE_MAX) else {
        return no("TypeError", "The challenge is missing or too long.");
    };
    // the order browsers write, which some servers compare as text
    Ok(format!(
        r#"{{"type":{},"challenge":{},"origin":{},"crossOrigin":false}}"#,
        json!(kind),
        json!(b64(&challenge)),
        json!(origin)
    ))
}

/// The question for `passkey-create`, and the client data it is for.
pub fn create_args(origin: &str, rp_id: &str, options: &Value, item: Option<&str>) -> Result<(Value, String), Refused> {
    if !rp_fits(origin, rp_id) {
        return no("SecurityError", "The relying party id does not match this site.");
    }
    let client = client_data("webauthn.create", options, origin)?;
    let user = options.get("user").cloned().unwrap_or(Value::Null);
    let Some(user_id) = bytes(user.get("id"), USER_ID_MAX) else {
        return no("TypeError", "The user id must be 1 to 64 bytes.");
    };
    let params = options.get("pubKeyCredParams").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut algorithms: Vec<i64> = vec![];
    for p in params.iter().take(LIST_MAX).filter(|p| p.get("type").and_then(Value::as_str) == Some("public-key")) {
        if let Some(alg) = p.get("alg").and_then(Value::as_i64).filter(|a| !algorithms.contains(a)) {
            algorithms.push(alg);
        }
    }
    if algorithms.is_empty() {
        if !params.is_empty() {
            return no("NotSupportedError", "None of the key types the site asks for is supported.");
        }
        algorithms = vec![-7, -257]; // WebAuthn's defaults
    }
    let rp_name = Some(text(options.pointer("/rp/name"))).filter(|n| !n.is_empty()).unwrap_or(rp_id.to_string());
    let mut args = json!({
        "rp_id": rp_id, "rp_name": rp_name,
        "user_id": b64(&user_id), "user_name": text(user.get("name")), "user_display_name": text(user.get("displayName")),
        "client_data_hash": b64(&Sha256::digest(client.as_bytes())),
        "algorithms": algorithms, "exclude": ids(options.get("excludeCredentials"))?,
        "origin": origin, "user_verified": true,
    });
    if let Some(id) = item {
        args["item_id"] = json!(id);
    }
    Ok((args, client))
}

/// The question for `passkey-get`, and the client data it is for.
pub fn get_args(origin: &str, rp_id: &str, options: &Value, credential: &str) -> Result<(Value, String), Refused> {
    if !rp_fits(origin, rp_id) {
        return no("SecurityError", "The relying party id does not match this site.");
    }
    let allow = allowed(options)?;
    if !allow.is_empty() && !allow.iter().any(|id| id == credential) {
        return no("NotAllowedError", "The site did not ask for that passkey.");
    }
    let client = client_data("webauthn.get", options, origin)?;
    let args = json!({
        "rp_id": rp_id, "credential_id": credential,
        "client_data_hash": b64(&Sha256::digest(client.as_bytes())), "user_verified": true,
    });
    Ok((args, client))
}

/// Safe's refusal as WebAuthn names it.
fn safe_said_no(reply: &Value) -> Refused {
    let said = reply.get("message").and_then(Value::as_str).unwrap_or("Safe could not use the passkey.");
    match reply.get("error").and_then(Value::as_str) {
        Some("excluded") => ("InvalidStateError", "A passkey for this account is already in Safe.".into()),
        Some("unsupported") => ("NotSupportedError", "None of the key types the site asks for is supported.".into()),
        _ => ("NotAllowedError", said.into()),
    }
}

fn auth_data(reply: &Value, rp_id: &str, flags: u8) -> Option<Vec<u8>> {
    let data = bytes(reply.get("authenticator_data"), 64 * 1024)?;
    let fits = data.len() >= 37 && data[..32] == Sha256::digest(rp_id.as_bytes())[..] && data[32] & flags == flags;
    fits.then_some(data)
}

fn strange() -> Refused {
    ("UnknownError", "Safe answered with a passkey that does not fit this site.".into())
}

/// The new passkey as the page gets it.
pub fn registration(reply: &Value, client: &str, rp_id: &str, options: &Value) -> Result<Value, Refused> {
    if reply.get("ok") != Some(&json!(true)) {
        return Err(safe_said_no(reply));
    }
    let made = || {
        let id = b64(&bytes(reply.get("credential_id"), CREDENTIAL_ID_MAX)?);
        Some(json!({
            "id": id, "rawId": id, "type": "public-key", "authenticatorAttachment": "platform",
            "response": {
                "clientDataJSON": b64(client.as_bytes()),
                "attestationObject": b64(&bytes(reply.get("attestation_object"), 64 * 1024)?),
                "authenticatorData": b64(&auth_data(reply, rp_id, FLAG_UP | FLAG_AT)?),
                "publicKey": b64(&bytes(reply.get("public_key"), 4096)?),
                "publicKeyAlgorithm": reply.get("public_key_algorithm")?.as_i64()?,
                "transports": ["internal", "hybrid"],
            },
            "clientExtensionResults": if options.pointer("/extensions/credProps") == Some(&json!(true)) {
                json!({ "credProps": { "rk": true } })
            } else {
                json!({})
            },
        }))
    };
    made().ok_or_else(strange)
}

/// A signature as the page gets it.
pub fn assertion(reply: &Value, client: &str, rp_id: &str, credential: &str) -> Result<Value, Refused> {
    if reply.get("ok") != Some(&json!(true)) {
        return Err(safe_said_no(reply));
    }
    let made = || {
        let id = b64(&bytes(reply.get("credential_id"), CREDENTIAL_ID_MAX)?);
        if id != credential {
            return None;
        }
        Some(json!({
            "id": id, "rawId": id, "type": "public-key", "authenticatorAttachment": "platform",
            "response": {
                "clientDataJSON": b64(client.as_bytes()),
                "authenticatorData": b64(&auth_data(reply, rp_id, FLAG_UP)?),
                "signature": b64(&bytes(reply.get("signature"), 4096)?),
                "userHandle": bytes(reply.get("user_handle"), USER_ID_MAX).map(|h| b64(&h)),
            },
            "clientExtensionResults": {},
        }))
    };
    made().ok_or_else(strange)
}

/// The passkeys a list offers: `{credentialId, title, username}`.
pub fn rows(reply: &Value, rp_id: &str) -> Vec<Value> {
    let list = reply.get("passkeys").and_then(Value::as_array).into_iter().flatten();
    list.filter(|p| p.get("rp_id").and_then(Value::as_str) == Some(rp_id))
        .filter(|p| bytes(p.get("credential_id"), CREDENTIAL_ID_MAX).is_some())
        .take(20)
        .map(|p| json!({ "credentialId": p.get("credential_id"), "title": p.get("title"), "username": p.get("username") }))
        .collect()
}

/// The login a new passkey belongs on: this site's, with the same username
/// and no passkey yet.
pub fn home_for(origin: &str, list: &Value, username: &str) -> Option<String> {
    let taken: Vec<&Value> = list
        .get("items")?
        .as_array()?
        .iter()
        .filter(|i| i.get("passkey").is_some_and(|p| !p.is_null()))
        .filter_map(|i| i.get("id"))
        .collect();
    safe::logins_ranked(origin, list)
        .into_iter()
        .filter(|(row, _)| !username.is_empty() && row["username"].as_str().is_some_and(|u| u.eq_ignore_ascii_case(username)))
        .find(|(row, _)| !taken.contains(&&row["id"]))
        .and_then(|(row, _)| row["id"].as_str().map(str::to_string))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "https://login.example.com";

    fn options() -> Value {
        json!({
            "challenge": b64(b"0123456789abcdef"), "rp": {"id": "example.com", "name": "Example"},
            "user": {"id": b64(b"u1"), "name": "kim@example.org", "displayName": "Kim"},
            "pubKeyCredParams": [{"type": "public-key", "alg": -7}, {"type": "other", "alg": -8}, {"type": "public-key", "alg": -257}],
            "excludeCredentials": [{"type": "public-key", "id": b64(b"old")}], "extensions": {"credProps": true}
        })
    }

    fn data(rp: &str, flags: u8) -> String {
        let mut d = Sha256::digest(rp.as_bytes()).to_vec();
        d.extend([flags, 0, 0, 0, 0]);
        b64(&d)
    }

    #[test]
    fn the_rp_is_the_page_or_its_parent() {
        assert!(rp_fits(ORIGIN, "example.com") && rp_fits(ORIGIN, "login.example.com") && rp_fits("http://localhost:3000", "localhost"));
        for bad in ["evil.com", "ample.com", "a.login.example.com", "", "Example.com"] {
            assert!(!rp_fits(ORIGIN, bad), "{bad}");
        }
        assert!(!rp_fits("http://example.com", "example.com"));
    }

    #[test]
    fn a_create_says_what_the_page_asked_for_and_the_origin_is_ours() {
        let (args, client) = create_args(ORIGIN, "example.com", &options(), Some("i-1")).unwrap();
        assert_eq!(args["algorithms"], json!([-7, -257]));
        assert_eq!(args["exclude"], json!([b64(b"old")]));
        assert_eq!(args["item_id"], "i-1");
        let c: Value = serde_json::from_str(&client).unwrap();
        assert_eq!((&c["type"], &c["origin"], &c["crossOrigin"]), (&json!("webauthn.create"), &json!(ORIGIN), &json!(false)));
        assert_eq!(args["client_data_hash"], b64(&Sha256::digest(client.as_bytes())));
        assert_eq!(create_args(ORIGIN, "evil.com", &options(), None).unwrap_err().0, "SecurityError");
        let mut o = options();
        o["user"]["id"] = json!(b64(&[1; 65]));
        assert_eq!(create_args(ORIGIN, "example.com", &o, None).unwrap_err().0, "TypeError");
        o = options();
        o["pubKeyCredParams"] = json!([{"type": "other", "alg": -7}]);
        assert_eq!(create_args(ORIGIN, "example.com", &o, None).unwrap_err().0, "NotSupportedError");
    }

    #[test]
    fn a_sign_in_uses_only_what_the_site_allows() {
        let mut o = json!({"challenge": b64(b"abc"), "allowCredentials": [{"type": "public-key", "id": b64(b"mine")}]});
        assert!(get_args(ORIGIN, "example.com", &o, &b64(b"mine")).is_ok());
        assert_eq!(get_args(ORIGIN, "example.com", &o, &b64(b"other")).unwrap_err().0, "NotAllowedError");
        o["allowCredentials"] = json!([]);
        assert!(get_args(ORIGIN, "example.com", &o, &b64(b"other")).is_ok());
        o["challenge"] = json!("");
        assert_eq!(get_args(ORIGIN, "example.com", &o, "x").unwrap_err().0, "TypeError");
    }

    #[test]
    fn an_answer_for_another_site_is_refused() {
        let reply = |rp: &str, flags| json!({"ok": true, "credential_id": b64(b"mine"), "signature": b64(b"sig"),
            "authenticator_data": data(rp, flags), "user_handle": null});
        let got = assertion(&reply("example.com", 0x05), "{}", "example.com", &b64(b"mine")).unwrap();
        assert_eq!(got["response"]["userHandle"], Value::Null);
        assert!(assertion(&reply("evil.com", 0x05), "{}", "example.com", &b64(b"mine")).is_err());
        assert!(assertion(&reply("example.com", 0x04), "{}", "example.com", &b64(b"mine")).is_err()); // nobody there
        assert!(assertion(&reply("example.com", 0x05), "{}", "example.com", &b64(b"other")).is_err());
        let made = json!({"ok": true, "credential_id": b64(b"new"), "attestation_object": b64(b"att"), "public_key": b64(b"pk"),
            "public_key_algorithm": -7, "authenticator_data": data("example.com", 0x45)});
        let got = registration(&made, "{}", "example.com", &options()).unwrap();
        assert_eq!(got["clientExtensionResults"]["credProps"]["rk"], true);
        assert_eq!(registration(&json!({"ok": false, "error": "excluded"}), "{}", "example.com", &options()).unwrap_err().0, "InvalidStateError");
    }

    #[test]
    fn a_new_passkey_goes_on_the_accounts_login() {
        let list = json!({"items": [
            {"id": "a", "kind": "login", "username": "kim@example.org", "urls": ["https://example.com"], "passkey": {"rp_id": "example.com"}},
            {"id": "b", "kind": "login", "username": "Kim@example.org", "urls": ["https://example.com"], "passkey": null},
            {"id": "c", "kind": "login", "username": "sam", "urls": ["https://example.com"]},
            {"id": "d", "kind": "login", "username": "kim@example.org", "urls": ["https://other.org"]}
        ]});
        assert_eq!(home_for(ORIGIN, &list, "kim@example.org").as_deref(), Some("b"));
        assert_eq!(home_for(ORIGIN, &list, "nobody"), None);
        assert_eq!(home_for(ORIGIN, &list, ""), None);
    }
}

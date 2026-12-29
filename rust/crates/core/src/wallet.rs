// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

//! Safe's cards and addresses for the browser, and what its Safe panel shows
//! (ewe-browser's `wallet.ts`). A list has names only: a card's brand, last
//! four digits and expiry, never its number. The values leave Safe for one
//! fill, of an item of the kind that was asked for; a card's only for a
//! secure page, and Safe asks for the password first when it wants to.

use serde_json::{Value, json};

use crate::safe;

/// How many rows a list has at most.
const LIMIT: usize = 30;

pub fn kind(text: &str) -> Option<&'static str> {
    match text {
        "card" => Some("card"),
        "address" => Some("address"),
        _ => None,
    }
}

/// May a card be filled here? Only over https, or on this computer.
pub fn card_origin_ok(origin: &str) -> bool {
    safe::origin_parts(origin)
        .is_some_and(|(scheme, host, _)| scheme == "https" || host == "localhost" || host.ends_with(".localhost"))
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

/// "Visa", "American Express": Safe's brand ids as people say them.
fn brand(id: &str) -> &str {
    match id.to_ascii_lowercase().as_str() {
        "visa" => "Visa",
        "mastercard" => "Mastercard",
        "amex" => "American Express",
        "discover" => "Discover",
        "jcb" => "JCB",
        "unionpay" => "UnionPay",
        "diners" => "Diners Club",
        "maestro" => "Maestro",
        "mir" => "Mir",
        _ => "Card",
    }
}

/// The rows for a card or an address field: `{id, title, sub}`.
pub fn rows(kind: &str, list: &Value) -> Vec<Value> {
    let items = list.get("items").and_then(Value::as_array).into_iter().flatten();
    items
        .filter(|item| text(item, "kind") == kind && !text(item, "id").is_empty())
        .take(LIMIT)
        .map(|item| {
            let sub = if kind == "card" {
                let card = item.get("card").cloned().unwrap_or(Value::Null);
                let last4 = Some(text(&card, "last4")).filter(|d| !d.is_empty() && d.chars().all(|c| c.is_ascii_digit()));
                let name = match last4 {
                    Some(d) => format!("{} •• {d}", brand(text(&card, "brand"))),
                    None => brand(text(&card, "brand")).to_string(),
                };
                joined(&[&name, text(&card, "expiry")], text(item, "title"))
            } else {
                let a = item.get("address").cloned().unwrap_or(Value::Null);
                joined(&[text(&a, "name"), text(&a, "line1"), text(&a, "city")], text(item, "title"))
            };
            json!({ "id": item.get("id"), "title": text(item, "title"), "sub": sub })
        })
        .collect()
}

/// The parts that say something the title doesn't, " · " between them.
fn joined(parts: &[&str], title: &str) -> String {
    parts.iter().filter(|p| !p.is_empty() && **p != title).copied().collect::<Vec<_>>().join(" · ")
}

/// Safe's `fields` as the page script takes them; None when they can't fill.
pub fn fill(kind: &str, reply: &Value) -> Option<Value> {
    if text(reply, "kind") != kind {
        return None;
    }
    let f = reply.get("fields").filter(|f| f.is_object())?;
    if kind == "address" {
        return Some(json!({ "kind": "address", "address": {
            "fullName": text(f, "full_name"), "givenName": text(f, "given_name"), "familyName": text(f, "family_name"),
            "organization": text(f, "organization"), "line1": text(f, "line1"), "line2": text(f, "line2"),
            "city": text(f, "city"), "region": text(f, "region"), "postalCode": text(f, "postal_code"),
            "country": text(f, "country"), "phone": text(f, "phone"), "email": text(f, "email"),
        }}));
    }
    let number: String = text(f, "number").chars().filter(|c| !matches!(c, ' ' | '-')).collect();
    if !(8..=19).contains(&number.len()) || !number.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let digits = |s: &str, n: usize| s.len() == n && s.chars().all(|c| c.is_ascii_digit());
    let month = text(f, "expiry_month");
    let year = text(f, "expiry_year");
    Some(json!({ "kind": "card", "card": {
        "holder": text(f, "holder"),
        "number": number,
        "expiryMonth": if digits(month, 2) { month } else { "" },
        "expiryYear": if digits(year, 4) { year } else { "" },
        "securityCode": text(f, "security_code"),
        "brand": text(f, "brand").to_ascii_lowercase(),
    }}))
}

/// The Safe panel's rows for a search: logins only, with where they belong.
pub fn found(list: &Value) -> Vec<Value> {
    let items = list.get("items").and_then(Value::as_array).into_iter().flatten();
    items
        .filter(|item| text(item, "kind") == "login")
        .take(LIMIT)
        .map(|item| {
            let url = item
                .get("urls")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .find(|u| safe::origin_parts(u).is_some());
            safe::row(item, url)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cards_only_where_nobody_listens() {
        assert!(card_origin_ok("https://shop.example"));
        assert!(card_origin_ok("http://localhost:3000"));
        assert!(!card_origin_ok("http://shop.example"));
        assert!(!card_origin_ok("http://localhost.evil.example"));
        assert!(!card_origin_ok("about:blank"));
    }

    #[test]
    fn rows_say_which_card_without_its_number() {
        let list = json!({"items": [
            {"id": "a", "kind": "card", "title": "Travel", "card": {"brand": "visa", "last4": "4242", "expiry": "08/2029", "holder": "Kim"}},
            {"id": "b", "kind": "login", "title": "Shop"},
            {"id": "c", "kind": "address", "title": "Home", "address": {"name": "Kim Example", "line1": "1 Main St", "city": "Springfield"}},
        ]});
        assert_eq!(rows("card", &list), vec![json!({"id": "a", "title": "Travel", "sub": "Visa •• 4242 · 08/2029"})]);
        assert_eq!(rows("address", &list), vec![json!({"id": "c", "title": "Home", "sub": "Kim Example · 1 Main St · Springfield"})]);
    }

    #[test]
    fn a_fill_is_of_the_kind_asked_for_and_whole() {
        let card = json!({"ok": true, "kind": "card", "fields": {"holder": "Kim", "number": "4242 4242 4242 4242",
            "expiry_month": "08", "expiry_year": "2029", "security_code": "123", "brand": "Visa"}});
        let got = fill("card", &card).unwrap();
        assert_eq!(got["card"]["number"], "4242424242424242");
        assert_eq!(got["card"]["expiryYear"], "2029");
        assert_eq!(fill("address", &card), None);
        assert_eq!(fill("card", &json!({"kind": "card", "fields": {"number": "12"}})), None);
        let home = json!({"kind": "address", "fields": {"full_name": "Kim Example", "postal_code": "12345"}});
        assert_eq!(fill("address", &home).unwrap()["address"]["postalCode"], "12345");
    }

    #[test]
    fn a_search_finds_logins_and_their_websites() {
        let list = json!({"items": [
            {"id": "a", "kind": "login", "title": "Shop", "username": "kim", "urls": ["ftp://x", "https://shop.example/login"], "has_password": true},
            {"id": "b", "kind": "note", "title": "Shop note"},
        ]});
        let got = found(&list);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0]["url"], "https://shop.example/login");
        assert_eq!(got[0]["hasPassword"], true);
    }
}

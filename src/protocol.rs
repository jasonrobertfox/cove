//! The browser signs JSON in insertion order. Refuse unknown fields, reordered
//! objects and non-integral numbers before checking the original signed bytes.
use anyhow::{Result, anyhow, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::Value as V;
#[cfg(test)]
use serde_json::json;
use std::{
    collections::HashSet,
    time::{SystemTime, UNIX_EPOCH},
};

pub const MAX_PACKET: usize = 4 * 1024 * 1024;
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn random() -> String {
    B64.encode(rand::random::<[u8; 32]>())
}
pub fn string(v: &V) -> Result<&str> {
    v.as_str().ok_or_else(|| anyhow!("Expected text"))
}
pub fn list(v: &V) -> Result<&[V]> {
    v.as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| anyhow!("Expected a list"))
}
pub fn number(v: &V) -> Result<u64> {
    v.as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or_else(|| anyhow!("Expected an integer"))
}
pub fn key<const N: usize>(v: &V) -> Result<[u8; N]> {
    let s = string(v)?;
    ensure!(s.len() == (N * 4).div_ceil(3), "Wrong key length");
    B64.decode(s)?
        .try_into()
        .map_err(|_| anyhow!("Invalid key"))
}
fn fields(obj: &V, names: &str) -> Result<()> {
    ensure!(
        obj.as_object()
            .is_some_and(|v| v.keys().map(String::as_str).eq(names.split(','))),
        "Unexpected fields"
    );
    Ok(())
}
fn signature(v: &V, id: &V) -> Result<()> {
    let ed = VerifyingKey::from_bytes(&key(id)?)?;
    let sig = Signature::from_bytes(&key(&v["sig"])?);
    let mut record = v.clone();
    record.as_object_mut().unwrap().shift_remove("sig");
    let bytes = serde_json::to_vec(&("cove/1", record))?;
    ed.verify_strict(&bytes, &sig)?;
    Ok(())
}
fn label(v: &V) -> Result<()> {
    let s = string(v)?;
    ensure!(!s.is_empty() && s.trim()==s && s.encode_utf16().count()<=36 && !s.chars().any(|c|c.is_control()||matches!(c,'\u{2028}'..='\u{202e}'|'\u{200b}'..='\u{200f}'|'\u{2066}'..='\u{2069}')),"Invalid name");
    Ok(())
}
pub fn member(m: &V, local: bool) -> Result<()> {
    fields(m, "id,box,name,url")?;
    let ed = VerifyingKey::from_bytes(&key(&m["id"])?)?;
    ensure!(
        !ed.is_weak() && m["id"] != m["box"] && key::<32>(&m["box"])? != [0; 32],
        "Invalid member key"
    );
    label(&m["name"])?;
    ensure!(
        crate::network::parse_peer(string(&m["url"])?)?.1.is_some() == local,
        "Wrong network"
    );
    Ok(())
}
pub fn by_url<'a>(r: &'a V, url: &str) -> Option<&'a V> {
    r["members"].as_array()?.iter().find(|m| m["url"] == url)
}
pub fn extend(history: &[V], delta: &[V], local: bool) -> Result<Vec<V>> {
    ensure!(
        !delta.is_empty() && history.len() + delta.len() <= 512,
        "Invalid membership length"
    );
    let mut all = history.to_vec();
    for r in delta {
        fields(r, "type,owner,n,prev,title,members,sig")?;
        let prev = all.last();
        ensure!(
            r["type"] == "roster"
                && r["n"] == all.len()
                && prev.map_or(r["prev"] == "", |p| p["owner"] == r["owner"]
                    && p["sig"] == r["prev"]
                    && p["title"] == r["title"]),
            "Conflicting membership history"
        );
        label(&r["title"])?;
        let members = list(&r["members"])?;
        ensure!(
            (1..=16).contains(&members.len()) && members[0]["id"] == r["owner"],
            "Invalid owner or group size"
        );
        for m in members {
            member(m, local)?
        }
        for name in ["id", "box", "name", "url"] {
            let mut unique = HashSet::new();
            for m in members {
                ensure!(
                    unique.insert(string(&m[name])?.to_lowercase()),
                    "Duplicate member field"
                )
            }
        }
        if let Some(p) = prev {
            let before = list(&p["members"])?;
            ensure!(
                members.len().abs_diff(before.len()) == 1,
                "Change one member at a time"
            );
            let (small, big) = if before.len() < members.len() {
                (before, members)
            } else {
                (members, before)
            };
            ensure!(small.iter().all(|v| big.contains(v)), "Member keys changed");
            if members.len() > before.len() {
                let m = members.iter().find(|m| !before.contains(m)).unwrap();
                ensure!(
                    !all.iter()
                        .any(|r| r["members"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|old| old["id"] == m["id"]
                                || old["box"] == m["box"]
                                || old["url"] == m["url"])),
                    "Retired device"
                );
            }
        } else {
            ensure!(members.len() == 1, "Invalid first roster")
        }
        signature(r, &r["owner"])?;
        all.push(r.clone());
    }
    Ok(all)
}
pub fn event(e: &V, chain: &[V]) -> Result<()> {
    fields(e, "type,owner,epoch,from,t,uid,slots,iv,data,sig")?;
    let r = chain
        .get(number(&e["epoch"])? as usize)
        .ok_or_else(|| anyhow!("Unknown membership version"))?;
    let members = list(&r["members"])?;
    ensure!(
        e["type"] == "post"
            && r["owner"] == e["owner"]
            && members.iter().any(|m| m["id"] == e["from"]),
        "Unauthorized sender"
    );
    ensure!(
        (1..=now() + 120000).contains(&number(&e["t"])?),
        "Check device clocks"
    );
    key::<18>(&e["uid"])?;
    key::<12>(&e["iv"])?;
    let data = string(&e["data"])?;
    ensure!(
        (21..=MAX_PACKET).contains(&data.len())
            && data
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "Invalid content"
    );
    let slots = list(&e["slots"])?;
    ensure!(slots.len() == members.len(), "Missing key slots");
    for (slot, m) in slots.iter().zip(members) {
        fields(slot, "id,e,c")?;
        ensure!(slot["id"] == m["id"], "Incorrect recipient");
        key::<32>(&slot["e"])?;
        key::<48>(&slot["c"])?;
    }
    signature(e, &e["from"])
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    pub fn signed(mut value: V, secret: u8) -> V {
        let bytes = serde_json::to_vec(&("cove/1", &value)).unwrap();
        value["sig"] = json!(
            B64.encode(
                SigningKey::from_bytes(&[secret; 32])
                    .sign(&bytes)
                    .to_bytes()
            )
        );
        value
    }
    pub fn person(n: u8) -> V {
        let id = SigningKey::from_bytes(&[n; 32]).verifying_key();
        json!({"id":B64.encode(id.as_bytes()),"box":B64.encode([n;32]),"name":format!("User {n}"),"url":format!("cove:{}",hex::encode(id.as_bytes()))})
    }
    pub fn genesis() -> V {
        let first = person(1);
        signed(
            json!({"type":"roster","owner":first["id"],"n":0,"prev":"","title":"Coffee","members":[first]}),
            1,
        )
    }
    #[test]
    fn rejects_modified_or_unauthorized_membership() {
        let g = genesis();
        let start = extend(&[], std::slice::from_ref(&g), false).unwrap();
        let r = json!({"type":"roster","owner":g["owner"],"n":1,"prev":g["sig"],"title":"Coffee","members":[person(1),person(2)]});
        assert!(extend(&start, &[signed(r.clone(), 2)], false).is_err());
        let mut next = signed(r, 1);
        assert!(extend(&start, &[next.clone()], false).is_ok());
        next["members"][1]["name"] = json!("Tampered");
        assert!(extend(&start, &[next], false).is_err());
    }
}

use crate::{
    network::{address, parse_peer},
    protocol::*,
};
use anyhow::{Result, anyhow, bail, ensure};
use iroh::SecretKey;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path};

const QUOTA: i64 = 1024 * 1024 * 1024;
pub struct Store {
    db: Connection,
    url: String,
    local: bool,
    history: Vec<V>,
    instance: String,
    used: i64,
    live: HashMap<String, V>,
}
fn get(db: &Connection, k: &str) -> Result<V> {
    let s: Option<String> = db
        .query_row("SELECT v FROM config WHERE k=?", [k], |r| r.get(0))
        .optional()?;
    Ok(serde_json::from_str(s.as_deref().unwrap_or("null"))?)
}
fn set(db: &Connection, k: &str, v: &V) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO config(k,v) VALUES(?,?)",
        params![k, v.to_string()],
    )?;
    Ok(())
}
fn insert(db: &Connection, e: &V, history: &[V], used: i64) -> Result<i64> {
    let id = string(&e["sig"])?;
    if db.query_row("SELECT EXISTS(SELECT 1 FROM posts WHERE id=?)", [id], |r| {
        r.get::<_, bool>(0)
    })? {
        return Ok(used);
    }
    event(e, history)?;
    let packet = serde_json::to_string(e)?;
    let size = packet.len() as i64;
    ensure!(size <= MAX_PACKET as i64, "Message too large");
    ensure!(used + size <= QUOTA, "Local storage limit reached");
    db.execute(
        "INSERT INTO posts(id,packet,size) VALUES(?,?,?)",
        params![id, packet, size],
    )?;
    Ok(used + size)
}
impl Store {
    pub fn open(file: &Path, port: Option<u16>) -> Result<(Self, [u8; 32])> {
        let db = Connection::open(file)?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; BEGIN IMMEDIATE;
         CREATE TABLE IF NOT EXISTS config(k TEXT PRIMARY KEY,v TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS posts(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,packet TEXT NOT NULL,size INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS invites(digest BLOB PRIMARY KEY,expiry INTEGER NOT NULL,peer TEXT UNIQUE,profile TEXT);")?;
        for k in ["transport", "automatic"] {
            if get(&db, k)?.is_null() {
                set(&db, k, &json!(random()))?
            }
        }
        db.execute_batch("COMMIT;")?;
        let secret = key::<32>(&get(&db, "transport")?)?;
        let url = address(SecretKey::from_bytes(&secret).public(), port);
        let history = match get(&db, "chain")? {
            V::Array(a) if !a.is_empty() => extend(&[], &a, port.is_some())?,
            _ => vec![],
        };
        ensure!(
            history.is_empty() || history.iter().any(|r| by_url(r, &url).is_some()),
            "Different device or test port for this profile"
        );
        let used = db.query_row("SELECT coalesce(sum(size),0) FROM posts", [], |r| r.get(0))?;
        Ok((
            Self {
                db,
                url,
                local: port.is_some(),
                history,
                instance: random(),
                used,
                live: HashMap::new(),
            },
            secret,
        ))
    }
    pub fn url(&self) -> &str {
        &self.url
    }
    pub fn voice_targets(&self) -> Vec<String> {
        let Some(r) = self.history.last() else {
            return vec![];
        };
        if by_url(r, &self.url).is_none() {
            return vec![];
        }
        self.live
            .iter()
            .filter(|(url, l)| {
                **url != self.url
                    && l["voice"] != ""
                    && l["at"].as_u64().unwrap_or(0) + 15000 > now()
                    && by_url(r, url).is_some()
            })
            .map(|(url, _)| url.clone())
            .collect()
    }
    fn commit(&mut self, h: Vec<V>) -> Result<V> {
        let tx = self.db.transaction()?;
        set(&tx, "chain", &json!(h))?;
        for m in list(&h.last().unwrap()["members"])? {
            tx.execute("DELETE FROM invites WHERE peer=?", [string(&m["url"])?])?;
        }
        tx.commit()?;
        self.history = h;
        self.live
            .retain(|url, _| by_url(self.history.last().unwrap(), url).is_some());
        Ok(json!({"ok":true}))
    }
    // Only the loopback API can access profile state. No peer request is ever
    // dispatched to this method, including requests from approved devices.
    pub fn private(&mut self, action: &str, d: &V) -> Result<V> {
        match action {
            "info" => Ok(
                json!({"url":self.url,"chain":self.history,"pass":get(&self.db,"automatic")?,"vault":get(&self.db,"vault")?}),
            ),
            "init" => {
                ensure!(
                    get(&self.db, "vault")?.is_null() && self.history.is_empty(),
                    "Already set up"
                );
                ensure!(
                    d["vault"]["version"] == 1 && string(&d["vault"]["data"])?.len() < 32768,
                    "Bad key vault"
                );
                let chain = list(&d["chain"])?;
                let mut url = self.url.clone();
                if !d["transport"].is_null() {
                    let secret = key::<32>(&d["transport"])?;
                    url = address(SecretKey::from_bytes(&secret).public(), parse_peer(&url)?.1);
                    ensure!(!chain.is_empty(), "Missing membership history");
                }
                let h = if chain.is_empty() {
                    vec![]
                } else {
                    extend(&[], chain, self.local)?
                };
                ensure!(
                    h.is_empty() || by_url(h.last().unwrap(), &url).is_some(),
                    "This backup belongs to another device"
                );
                let tx = self.db.transaction()?;
                set(&tx, "vault", &d["vault"])?;
                if !d["transport"].is_null() {
                    set(&tx, "transport", &d["transport"])?
                }
                set(&tx, "chain", &json!(h))?;
                let mut used = self.used;
                if !d["events"].is_null() {
                    for e in list(&d["events"])? {
                        used = insert(&tx, e, &h, used)?;
                    }
                }
                tx.commit()?;
                self.history = h;
                self.used = used;
                Ok(json!({"ok":true}))
            }
            "commit" => {
                let chain = list(&d["chain"])?;
                ensure!(
                    !get(&self.db, "vault")?.is_null()
                        && chain.len() >= self.history.len()
                        && chain.starts_with(&self.history),
                    "Conflicting group history. Reopen Cove."
                );
                if chain.len() == self.history.len() {
                    return Ok(json!({"ok":true}));
                }
                let h = extend(&self.history, &chain[self.history.len()..], self.local)?;
                ensure!(
                    !self.history.is_empty() || by_url(h.last().unwrap(), &self.url).is_some(),
                    "No matching admission"
                );
                self.commit(h)
            }
            "cancel" => {
                ensure!(self.history.is_empty(), "Profile is already active");
                self.db.execute("DELETE FROM config WHERE k='vault'", [])?;
                Ok(json!({"ok":true}))
            }
            "backup" => Ok(json!({"transport":get(&self.db,"transport")?})),
            "archive" => {
                let mut after = number(&d["after"])? as i64;
                let mut q = self
                    .db
                    .prepare("SELECT seq,packet FROM posts WHERE seq>? ORDER BY seq LIMIT 128")?;
                let mut rows = q.query([after])?;
                let mut events = vec![];
                let mut size = 0;
                while let Some(r) = rows.next()? {
                    let raw: String = r.get(1)?;
                    if !events.is_empty() && size + raw.len() > MAX_PACKET {
                        break;
                    }
                    after = r.get(0)?;
                    size += raw.len();
                    events.push(serde_json::from_str::<V>(&raw)?);
                }
                Ok(json!({"events":events,"after":after}))
            }
            _ => bail!("Unknown command"),
        }
    }
    fn apply(&mut self, action: &str, source: &str, d: &V) -> Result<V> {
        let r = self.history.last().unwrap();
        ensure!(
            r["members"][0]["url"] == self.url && source != self.url,
            "Only the group owner accepts invitations"
        );
        if by_url(r, source).is_some() {
            return Ok(json!({"chain":self.history}));
        }
        let digest = Sha256::digest(key::<32>(&d["token"])?).to_vec();
        let row = self
            .db
            .query_row(
                "SELECT peer,profile FROM invites WHERE digest=? AND expiry>?",
                params![digest, now() as i64],
                |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                    ))
                },
            )
            .optional()?;
        let Some((peer, profile)) = row else {
            bail!("Invite expired or declined. Ask for a new code.")
        };
        ensure!(
            peer.as_ref().is_none_or(|u| u == source),
            "Invite already used"
        );
        match action {
            "apply" => {
                let m = &d["member"];
                member(m, self.local)?;
                ensure!(
                    m["url"] == source && !self.history.iter().any(|r| by_url(r, source).is_some()),
                    "Create a new device to rejoin"
                );
                ensure!(
                    !list(&r["members"])?.iter().any(|u| u["name"]
                        .as_str()
                        .unwrap()
                        .to_lowercase()
                        == m["name"].as_str().unwrap().to_lowercase()),
                    "Name already in use. Cancel and pick another."
                );
                let raw = m.to_string();
                ensure!(profile.is_none_or(|p| p == raw), "Invite already used");
                if peer.is_none() {
                    self.db.execute(
                        "UPDATE invites SET peer=?,profile=? WHERE digest=?",
                        params![source, raw, digest],
                    )?;
                }
            }
            "withdraw" | "status" => {
                ensure!(peer.is_some(), "Request expired");
                if action == "withdraw" {
                    self.db
                        .execute("DELETE FROM invites WHERE digest=?", [digest])?;
                }
            }
            _ => bail!("Unknown action"),
        }
        Ok(json!({"pending":true}))
    }
    pub fn rpc(&mut self, source: Option<&str>, action: &str, d: &V) -> Result<V> {
        let url = source.unwrap_or(&self.url).to_owned();
        let r = self
            .history
            .last()
            .ok_or_else(|| anyhow!("This device has no active group"))?;
        if matches!(action, "apply" | "status" | "withdraw") {
            return self.apply(action, &url, d);
        }
        let me = by_url(r, &url);
        if me.is_none() {
            let known = self.history.iter().any(|v| by_url(v, &url).is_some());
            if action == "sync" && known {
                let end = self
                    .history
                    .iter()
                    .position(|v| by_url(v, &url).is_some())
                    .unwrap();
                let limit = self
                    .history
                    .iter()
                    .skip(end)
                    .position(|v| by_url(v, &url).is_none())
                    .unwrap()
                    + end;
                return Ok(json!({"removed":true,"chain":self.history[..=limit]}));
            }
            if action == "introduce" && !known && by_url(r, &self.url).is_some() {
                let incoming = list(&d["history"])?;
                ensure!(
                    incoming.starts_with(&self.history),
                    "Conflicting membership"
                );
                let h = extend(&self.history, &incoming[self.history.len()..], self.local)?;
                ensure!(by_url(h.last().unwrap(), &url).is_some(), "Unapproved peer");
                return self.commit(h);
            }
            bail!("Unapproved peer")
        }
        ensure!(by_url(r, &self.url).is_some(), "Inactive device");
        let me = me.unwrap();
        let admin = source.is_none() && me["id"] == r["owner"];
        if admin {
            self.db
                .execute("DELETE FROM invites WHERE expiry<=?", [now() as i64])?;
        }
        match action {
            "invite" if admin => {
                let count: u32 = self
                    .db
                    .query_row("SELECT count(*) FROM invites", [], |r| r.get(0))?;
                ensure!(
                    count < 24 && list(&r["members"])?.len() < 16,
                    "Invitation or group limit reached"
                );
                let token = json!(random());
                let digest = Sha256::digest(key::<32>(&token)?).to_vec();
                self.db.execute(
                    "INSERT INTO invites(digest,expiry) VALUES(?,?)",
                    params![digest, now() as i64 + 900_000],
                )?;
                Ok(json!({"token":token}))
            }
            "reject" if admin => {
                self.db.execute(
                    "DELETE FROM invites WHERE json_extract(profile,'$.id')=?",
                    [string(&d["id"])?],
                )?;
                Ok(json!({"ok":true}))
            }
            "update" => {
                let h = extend(&self.history, list(&d["delta"])?, self.local)?;
                self.commit(h)
            }
            "sync" => {
                let count = number(&d["count"])? as usize;
                let mut after = if d["instance"] == self.instance {
                    number(&d["after"])? as i64
                } else {
                    0
                };
                if d["voice"] != "" {
                    key::<32>(&d["voice"])?;
                }
                let at = now();
                self.live
                    .insert(url, json!({"id":me["id"],"voice":d["voice"],"at":at}));
                self.live
                    .retain(|_, v| v["at"].as_u64().unwrap() + 15_000 > at);
                let mut q = self
                    .db
                    .prepare("SELECT seq,id FROM posts WHERE seq>? ORDER BY seq LIMIT 512")?;
                let mut rows = q.query([after])?;
                let mut ids = Vec::<String>::new();
                while let Some(row) = rows.next()? {
                    after = row.get(0)?;
                    ids.push(row.get(1)?)
                }
                let mut pending = vec![];
                if admin {
                    let mut q = self
                        .db
                        .prepare("SELECT profile FROM invites WHERE profile IS NOT NULL")?;
                    for v in q.query_map([], |r| r.get::<_, String>(0))? {
                        pending.push(serde_json::from_str::<V>(&v?)?)
                    }
                }
                Ok(
                    json!({"instance":self.instance,"count":self.history.len(),"head":r["sig"],"chain":self.history.get(count..).unwrap_or_default(),"after":after,"ids":ids,"more":ids.len()==512,"live":self.live.values().collect::<Vec<_>>(),"pending":pending,"used":self.used,"quota":QUOTA}),
                )
            }
            "read" => {
                let ids = list(&d["ids"])?;
                ensure!(ids.len() <= 32, "Too many messages requested");
                let mut q = self.db.prepare("SELECT packet FROM posts WHERE id=?")?;
                let mut events = vec![];
                let mut size = 0;
                for id in ids {
                    key::<64>(id)?;
                    if let Some(raw) = q
                        .query_row([string(id)?], |r| r.get::<_, String>(0))
                        .optional()?
                    {
                        if !events.is_empty() && size + raw.len() > MAX_PACKET {
                            break;
                        }
                        size += raw.len();
                        events.push(serde_json::from_str::<V>(&raw)?);
                    }
                }
                Ok(json!({"events":events}))
            }
            "put" if source.is_none() => {
                self.used = insert(&self.db, &d["event"], &self.history, self.used)?;
                Ok(json!({"ok":true}))
            }
            _ => bail!("Unapproved action"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::tests::{genesis, person, signed};

    fn owner() -> Store {
        let (mut db, _) = Store::open(Path::new(":memory:"), None).unwrap();
        db.url = string(&person(1)["url"]).unwrap().into();
        db.private(
            "init",
            &json!({"chain":[genesis()],"vault":{"version":1,"data":"test"}}),
        )
        .unwrap();
        db
    }
    fn approval() -> V {
        let g = genesis();
        signed(
            json!({"type":"roster","owner":g["owner"],"n":1,"prev":g["sig"],"title":"Coffee","members":[person(1),person(2)]}),
            1,
        )
    }
    #[test]
    fn invitation_is_bound_to_one_requester_and_not_access() {
        let mut db = owner();
        let token = db.rpc(None, "invite", &V::Null).unwrap()["token"].clone();
        let applicant = person(2);
        let source = Some(string(&applicant["url"]).unwrap());
        let other = person(3);
        let stranger = Some(string(&other["url"]).unwrap());
        let request = json!({"token":token,"member":applicant});
        assert!(db.rpc(stranger, "apply", &request).is_err());
        assert!(db.rpc(source, "apply", &request).unwrap()["pending"] == true);
        assert!(
            db.rpc(stranger, "apply", &json!({"token":token,"member":other}))
                .is_err()
        );
        assert!(db.rpc(source, "read", &json!({"ids":[]})).is_err());
        db.rpc(None, "update", &json!({"delta":[approval()]}))
            .unwrap();
        assert!(db.rpc(source, "status", &request).unwrap()["chain"][1] == approval());
        assert!(
            db.rpc(stranger, "apply", &json!({"token":token,"member":other}))
                .is_err()
        );
        for name in [
            "quit", "info", "backup", "invite", "reject", "init", "put", "cancel", "archive",
        ] {
            assert!(db.rpc(source, name, &request).is_err());
        }
    }
    #[test]
    fn expired_invitation_cannot_admit_a_device() {
        let mut db = owner();
        let token = db.rpc(None, "invite", &V::Null).unwrap()["token"].clone();
        db.db.execute("UPDATE invites SET expiry=0", []).unwrap();
        let applicant = person(2);
        let request = json!({"token":token,"member":applicant});
        assert!(
            db.rpc(Some(string(&applicant["url"]).unwrap()), "apply", &request)
                .is_err()
        );
    }
    #[test]
    fn a_removed_peer_learns_only_its_own_removal() {
        let mut db = owner();
        let a = approval();
        let removal = signed(
            json!({"type":"roster","owner":a["owner"],"n":2,"prev":a["sig"],"title":"Coffee","members":[person(1)]}),
            1,
        );
        let next = signed(
            json!({"type":"roster","owner":a["owner"],"n":3,"prev":removal["sig"],"title":"Coffee","members":[person(1),person(3)]}),
            1,
        );
        db.rpc(None, "update", &json!({"delta":[a,removal,next]}))
            .unwrap();
        let applicant = person(2);
        let source = Some(string(&applicant["url"]).unwrap());
        assert!(db.rpc(source, "read", &json!({"ids":[]})).is_err());
        let reply = db.rpc(source, "sync", &json!({})).unwrap();
        assert_eq!(reply["chain"].as_array().unwrap().len(), 3);
        assert_eq!(reply["chain"][2], removal);
    }
    #[test]
    fn invalid_import_is_rolled_back() {
        let (mut db, _) = Store::open(Path::new(":memory:"), None).unwrap();
        db.url = string(&person(1)["url"]).unwrap().into();
        let request =
            json!({"vault":{"version":1,"data":"test"},"chain":[genesis()],"events":[{}]});
        assert!(db.private("init", &request).is_err());
        assert!(db.private("info", &V::Null).unwrap()["vault"].is_null());
        assert!(db.history.is_empty());
    }
}

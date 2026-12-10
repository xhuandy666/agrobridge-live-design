use std::fs;
use std::path::Path;
use std::time::Duration;

use agrobridge_core::Term;
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit, Payload},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tauri::{AppHandle, Manager};

use crate::credentials;

pub struct Storage {
    db: Connection,
    cipher: XChaCha20Poly1305,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dictionary {
    pub version: String,
    pub terms: Vec<Term>,
}

fn failure() -> String {
    "无法读取或写入本机加密资料。".into()
}

impl Storage {
    pub fn open(app: &AppHandle, create: bool) -> Result<Option<Self>, String> {
        let folder = app.path().app_local_data_dir().map_err(|_| failure())?;
        let path = folder.join("workspace.sqlite3");
        let exists = path.try_exists().map_err(|_| failure())?;
        if !exists && !create {
            return Ok(None);
        }
        let key = credentials::store_key(!exists && create)?;
        if !exists {
            fs::create_dir_all(&folder).map_err(|_| failure())?;
        }
        let db = Connection::open(path).map_err(|_| failure())?;
        db.busy_timeout(Duration::from_secs(4))
            .map_err(|_| failure())?;
        db.execute_batch(
            "PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS encrypted_record (
                category TEXT NOT NULL, id TEXT NOT NULL, payload BLOB NOT NULL,
                PRIMARY KEY(category,id)
            );",
        )
        .map_err(|_| failure())?;
        Ok(Some(Self {
            db,
            cipher: XChaCha20Poly1305::new((&key).into()),
        }))
    }

    fn decode<T: DeserializeOwned>(
        &self,
        category: &str,
        id: &str,
        saved: &[u8],
    ) -> Result<T, String> {
        let (nonce, contents) = saved.split_at_checked(24).ok_or_else(failure)?;
        let aad = format!("{category}/{id}");
        let data = self
            .cipher
            .decrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg: contents,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| failure())?;
        serde_json::from_slice(&data).map_err(|_| failure())
    }

    pub fn put<T: Serialize>(&self, category: &str, id: &str, value: &T) -> Result<(), String> {
        let data = serde_json::to_vec(value).map_err(|_| failure())?;
        if data.len() > 8 * 1024 * 1024 {
            return Err("单份资料超过 8 MB。".into());
        }
        let mut nonce = [0; 24];
        getrandom::fill(&mut nonce).map_err(|_| failure())?;
        let aad = format!("{category}/{id}");
        let encrypted = self
            .cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &data,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| failure())?;
        let mut saved = nonce.to_vec();
        saved.extend(encrypted);
        self.db
            .execute(
                "INSERT INTO encrypted_record(category,id,payload) VALUES(?1,?2,?3)
             ON CONFLICT(category,id) DO UPDATE SET payload=excluded.payload",
                params![category, id, saved],
            )
            .map_err(|_| failure())?;
        Ok(())
    }

    pub fn get<T: DeserializeOwned>(&self, category: &str, id: &str) -> Result<Option<T>, String> {
        let saved = self
            .db
            .query_row(
                "SELECT payload FROM encrypted_record WHERE category=?1 AND id=?2",
                params![category, id],
                |row| row.get::<_, Vec<u8>>(0),
            )
            .optional()
            .map_err(|_| failure())?;
        saved
            .map(|saved| self.decode(category, id, &saved))
            .transpose()
    }

    pub fn list<T: DeserializeOwned>(&self, category: &str) -> Result<Vec<T>, String> {
        let mut statement = self
            .db
            .prepare("SELECT id,payload FROM encrypted_record WHERE category=?1")
            .map_err(|_| failure())?;
        let rows = statement
            .query_map([category], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
            })
            .map_err(|_| failure())?;
        rows.map(|row| {
            let (id, saved) = row.map_err(|_| failure())?;
            self.decode(category, &id, &saved)
        })
        .collect()
    }

    pub fn clear(&self, category: &str) -> Result<(), String> {
        self.db
            .execute("DELETE FROM encrypted_record WHERE category=?1", [category])
            .map_err(|_| failure())?;
        Ok(())
    }
}

pub fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    const LIMIT: u64 = 10 * 1024 * 1024;
    use std::io::Read;
    let file = fs::File::open(path).map_err(|_| "无法打开词表文件。".to_string())?;
    let mut data = Vec::new();
    file.take(LIMIT + 1)
        .read_to_end(&mut data)
        .map_err(|_| "无法读取词表文件。".to_string())?;
    if data.len() as u64 > LIMIT {
        return Err("词表文件超过 10 MB。".into());
    }
    Ok(data)
}

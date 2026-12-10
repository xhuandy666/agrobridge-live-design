use base64::{Engine, engine::general_purpose::STANDARD};
use std::sync::Mutex;

const SERVICE: &str = "AgroBridge Live";
static KEY_LOCK: Mutex<()> = Mutex::new(());

fn entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, name).map_err(|_| error())
}

pub fn error() -> String {
    "无法访问系统凭据库。请检查 Windows 凭据管理器或 macOS 钥匙串。".into()
}

pub fn read(name: &str) -> Result<Option<String>, String> {
    match entry(name)?.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(error()),
    }
}

pub fn save(name: &str, secret: &str) -> Result<(), String> {
    entry(name)?.set_password(secret).map_err(|_| error())
}

pub fn clear(name: &str) -> Result<(), String> {
    match entry(name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err(error()),
    }
}

pub fn store_key(create: bool) -> Result<[u8; 32], String> {
    let _lock = KEY_LOCK.lock().map_err(|_| error())?;
    if let Some(encoded) = read("Encrypted workspace")? {
        return STANDARD
            .decode(encoded)
            .ok()
            .and_then(|key| key.try_into().ok())
            .ok_or_else(error);
    }
    if !create {
        return Err("本机资料的加密密钥不可用。".into());
    }
    let mut key = [0; 32];
    getrandom::fill(&mut key).map_err(|_| error())?;
    save("Encrypted workspace", &STANDARD.encode(key))?;
    Ok(key)
}

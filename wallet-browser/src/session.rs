//! Private operations for one delegated scan or payment. No network access.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
#[cfg(feature = "testnet")]
use wallet::private_spend_rpc::DevelopmentPrivateSpendAuthority as Authority;
#[cfg(not(feature = "testnet"))]
use wallet::private_spend_rpc::SourcePrivateSpendAuthority as Authority;
use wallet::WalletStore;
use zeroize::Zeroizing;

#[derive(Debug)]
pub struct Error(pub &'static str);
impl From<&'static str> for Error {
    fn from(code: &'static str) -> Self {
        Self(code)
    }
}
impl From<wallet::WalletError> for Error {
    fn from(_: wallet::WalletError) -> Self {
        Self("wallet")
    }
}
pub type Result<T> = std::result::Result<T, Error>;

#[cfg(feature = "testnet")]
pub const GENESIS: &str = "0x4a815cc3651a6c042e6b088b7aaeba73eb9328792cd8bb242a909e1eab99c279";
#[cfg(feature = "testnet")]
const MANIFEST: &[u8] = include_bytes!("../testnet.json");

#[cfg(not(feature = "testnet"))]
pub const GENESIS: &str = "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3";
#[cfg(not(feature = "testnet"))]
const MANIFEST: &[u8] = include_bytes!("../smzl.json");

pub fn hex_bytes<const N: usize>(s: &str) -> Result<[u8; N]> {
    let mut out = [0; N];
    hex::decode_to_slice(s.strip_prefix("0x").ok_or("invalid")?, &mut out)
        .map_err(|_| "invalid")?;
    Ok(out)
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Hello,
    Open {
        ledger: Option<String>,
        backup: String,
        password: Vec<u8>,
        address: String,
        config: Value,
        parameters: Value,
        genesis: String,
        height: u64,
        hash: String,
    },
    ScanKey,
    ThinSnapshot {
        snapshot: String,
    },
    Pay {
        recipient: String,
        amount: String,
        fee: String,
    },
    Ack {
        hash: String,
    },
}

pub struct Session {
    pub store: WalletStore,
    pub authority: Authority,
    pub(super) target: (u64, [u8; 32]),
    pub(super) thin: crate::thin::State,
    pub sent: Option<([u8; 32], [u8; 48])>,
}

fn open_store(source: &[u8], backup: &str, password: &[u8], address: &str) -> Result<WalletStore> {
    let pass = std::str::from_utf8(password).map_err(|_| "password")?;
    if pass.is_empty() || pass.len() > 1024 || backup.len() != 1264 {
        return Err(Error("invalid"));
    }
    let bytes = STANDARD.decode(backup).map_err(|_| "invalid")?;
    if bytes.len() != 948 {
        return Err(Error("invalid"));
    }
    let store = {
        let data = if source.is_empty() { &bytes } else { source };
        // v20 version + bincode byte count + 16-byte salt. Require the same
        // backup lineage as well as AEAD authentication and address equality.
        if !data.starts_with(&bytes[..28]) {
            return Err(Error("identity"));
        }
        WalletStore::open_browser(data, pass).map_err(|_| "password")?
    };
    if store.primary_address()?.encode()? != address {
        return Err(Error("identity"));
    }
    Ok(store)
}

pub fn handle(dir: &[u8], session: &mut Option<Session>, req: Request) -> Result<Value> {
    match req {
        Request::Hello => Ok(json!({"protocol":1})),
        Request::Open {
            ledger,
            backup,
            password,
            address,
            config,
            parameters,
            genesis,
            height,
            hash,
        } => {
            let password = Zeroizing::new(password);
            if session.is_some() || height > u32::MAX as u64 || genesis != GENESIS {
                return Err(Error("network"));
            }
            // Chromium transports the development manifest's large u64 limbs
            // as decimal strings. Restore only that field before exact comparison.
            #[cfg(feature = "testnet")]
            let config = {
                let mut config = config;
                let root = config
                    .pointer_mut("/networkManifest/development_candidate/note_genesis_root")
                    .and_then(Value::as_array_mut)
                    .ok_or("network")?;
                for limb in root {
                    if let Some(text) = limb.as_str() {
                        *limb = Value::from(text.parse::<u64>().map_err(|_| "network")?);
                    }
                }
                config
            };
            let authority = Authority::from_verified_node(
                MANIFEST,
                hex_bytes(GENESIS)?,
                hex_bytes(&genesis)?,
                &config,
                &parameters,
                height,
            )
            .map_err(|_| "network")?;
            let store = open_store(dir, &backup, &password, &address)?;
            #[cfg(not(feature = "testnet"))]
            store.initialize_private_spend_source_context(&authority)?;
            #[cfg(feature = "testnet")]
            store.initialize_private_spend_development_context(&authority)?;
            let thin = crate::thin::State::open(&store, ledger)?;
            let s = Session {
                thin,

                store,
                authority,
                target: (height, hex_bytes(&hash)?),

                sent: None,
            };
            *session = Some(s);
            Ok(json!({}))
        }
        command => {
            let s = session.as_mut().ok_or("locked")?;
            match command {
                Request::ScanKey if s.sent.is_none() => crate::thin::scan_key(s),
                Request::ThinSnapshot { snapshot } if s.sent.is_none() => {
                    crate::thin::accept(s, snapshot)
                }

                Request::Pay {
                    recipient,
                    amount,
                    fee,
                } if s.sent.is_none() => crate::thin::pay(s, &recipient, &amount, &fee),
                Request::Ack { hash } => {
                    let (_, expected) = s.sent.ok_or("invalid")?;
                    if hex_bytes::<48>(&hash)? != expected {
                        return Err(Error("uncertain"));
                    }
                    crate::thin::ack(s, expected)
                }
                _ => Err(Error("invalid")),
            }
        }
    }
}

//! The engine has no HTTP client. Chrome supplies public data and the pinned
//! verifier's header fields. Never accept filenames, arbitrary RPC or shell commands.
use crate::{body::checked_actions, spend};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
#[cfg(not(target_family = "wasm"))]
use sha2::{Digest, Sha256};
#[cfg(not(target_family = "wasm"))]
use std::{io::Write, path::Path};
#[cfg(all(feature = "testnet", target_family = "wasm"))]
use wallet::private_spend_rpc::DevelopmentPrivateSpendAuthority as Authority;
#[cfg(not(all(feature = "testnet", target_family = "wasm")))]
use wallet::private_spend_rpc::SourcePrivateSpendAuthority as Authority;
use wallet::{store::PrivateSpendAttemptStatus, Poseidon2V8CanonicalBlock, WalletStore};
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

#[cfg(not(target_family = "wasm"))]
type Storage = Path;
#[cfg(target_family = "wasm")]
type Storage = [u8];

#[cfg(all(feature = "testnet", target_family = "wasm"))]
pub const GENESIS: &str = "0x4a815cc3651a6c042e6b088b7aaeba73eb9328792cd8bb242a909e1eab99c279";
#[cfg(all(feature = "testnet", target_family = "wasm"))]
const MANIFEST: &[u8] = include_bytes!("../testnet.json");

#[cfg(not(all(feature = "testnet", target_family = "wasm")))]
pub const GENESIS: &str = "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3";
#[cfg(not(all(feature = "testnet", target_family = "wasm")))]
const MANIFEST: &[u8] = include_bytes!("../smzl.json");

const CHUNK: usize = 1024 * 1024;

pub fn hex_bytes<const N: usize>(s: &str) -> Result<[u8; N]> {
    let mut out = [0; N];
    hex::decode_to_slice(s.strip_prefix("0x").ok_or("invalid")?, &mut out)
        .map_err(|_| "invalid")?;
    Ok(out)
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanMode {
    #[default]
    Enhanced,
    #[cfg(target_family = "wasm")]
    Standard,
    #[cfg(target_family = "wasm")]
    ResumeStandard,
    #[cfg(target_family = "wasm")]
    Thin,
    #[cfg(target_family = "wasm")]
    Compact,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Hello,
    Open {
        #[serde(default)]
        mode: ScanMode,
        #[cfg(target_family = "wasm")]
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
    #[cfg(target_family = "wasm")]
    ScanKey,
    #[cfg(target_family = "wasm")]
    ThinSnapshot {
        snapshot: String,
    },
    #[cfg(target_family = "wasm")]
    CompactResume {
        cache: Option<String>,
    },
    #[cfg(target_family = "wasm")]
    CompactPage {
        page: String,
    },
    #[cfg(target_family = "wasm")]
    CompactFinish,
    Rewind,
    Chunk {
        header: Header,
        index: usize,
        data: String,
    },
    Balance,
    Pay {
        recipient: String,
        amount: String,
        fee: String,
    },
    Ack {
        hash: String,
    },
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Header {
    height: u64,
    hash: String,
    parent: String,
    root: String,
    count: u32,
    digest: String,
    size: usize,
}

pub struct Session {
    mode: ScanMode,
    pub store: WalletStore,
    pub authority: Authority,
    pub(super) target: (u64, [u8; 32]),
    #[cfg(target_family = "wasm")]
    pub(super) thin: crate::thin::State,
    #[cfg(target_family = "wasm")]
    pub(super) compact: Option<crate::compact::State>,
    partial: Option<(Header, Vec<u8>)>,
    pub sent: Option<([u8; 32], [u8; 48])>,
}

fn open_store(
    source: &Storage,
    _mode: ScanMode,
    backup: &str,
    password: &[u8],
    address: &str,
) -> Result<WalletStore> {
    let pass = std::str::from_utf8(password).map_err(|_| "password")?;
    if pass.is_empty() || pass.len() > 1024 || backup.len() != 1264 {
        return Err(Error("invalid"));
    }
    let bytes = STANDARD.decode(backup).map_err(|_| "invalid")?;
    if bytes.len() != 948 {
        return Err(Error("invalid"));
    }
    #[cfg(target_family = "wasm")]
    let store = {
        let data = if source.is_empty() { &bytes } else { source };
        // v20 version + bincode byte count + 16-byte salt. Require the same
        // backup lineage as well as AEAD authentication and address equality.
        if !data.starts_with(&bytes[..28]) {
            return Err(Error("identity"));
        }
        WalletStore::open_browser(
            data,
            pass,
            !matches!(_mode, ScanMode::Enhanced),
            matches!(_mode, ScanMode::ResumeStandard),
        )
        .map_err(|_| "password")?
    };
    #[cfg(not(target_family = "wasm"))]
    let store = native_store(source, &bytes, pass, address)?;
    if store.primary_address()?.encode()? != address {
        return Err(Error("identity"));
    }
    Ok(store)
}

#[cfg(not(target_family = "wasm"))]
fn native_store(dir: &Path, bytes: &[u8], pass: &str, address: &str) -> Result<WalletStore> {
    let path = dir.join(format!("{:x}.db", Sha256::digest(bytes)));
    if !path.try_exists().map_err(|_| "storage")? {
        // Authenticate and check the wallet identity before publishing a new
        // working copy. Only encrypted WalletStore bytes ever touch disk.
        let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| "storage")?;
        tmp.write_all(bytes)
            .and_then(|_| tmp.as_file().sync_all())
            .map_err(|_| "storage")?;
        let fresh = WalletStore::open_read_only(tmp.path(), pass).map_err(|_| "password")?;
        if fresh.primary_address()?.encode()? != address {
            return Err(Error("identity"));
        }
        drop(fresh);
        tmp.persist_noclobber(&path).map_err(|_| "storage")?;
    }
    if path.is_symlink() {
        return Err(Error("storage"));
    }
    WalletStore::open(path, pass).map_err(|_| Error("password"))
}

impl Session {
    fn cursor(&self) -> Result<Value> {
        let t = self.store.poseidon2_v8_tip()?;
        Ok(json!({"height":t.height,"hash":format!("0x{}",hex::encode(t.block_hash))}))
    }

    pub fn complete(&self) -> Result<()> {
        let t = self.store.poseidon2_v8_tip()?;
        if self.partial.is_some() || (t.height, t.block_hash) != self.target {
            return Err(Error("incomplete"));
        }
        Ok(())
    }

    fn chunk(&mut self, header: Header, index: usize, data: &str) -> Result<Value> {
        let t = self.store.poseidon2_v8_tip()?;
        if t.height.checked_add(1) != Some(header.height)
            || header.height > self.target.0
            || hex_bytes::<32>(&header.parent)? != t.block_hash
            || !(1..=64 * CHUNK + 40004).contains(&header.size)
            || index >= header.size.div_ceil(CHUNK)
            || header.count > 10000
        {
            return Err(Error("block"));
        }
        let hash = hex_bytes(&header.hash)?;
        if header.height == self.target.0 && hash != self.target.1 {
            return Err(Error("block"));
        }
        let (bound, mut bytes) = self
            .partial
            .take()
            .unwrap_or_else(|| (header.clone(), Vec::new()));
        if header != bound || bytes.len() != index * CHUNK {
            return Err(Error("block"));
        }
        let len = CHUNK.min(header.size - bytes.len());
        if data.len() != 2 + len * 2 {
            return Err(Error("block"));
        }
        bytes.extend(hex::decode(data.strip_prefix("0x").ok_or("block")?).map_err(|_| "block")?);
        if bytes.len() < header.size {
            self.partial = Some((header, bytes));
            return Ok(json!({"more":true}));
        }
        let actions = checked_actions(
            hex_bytes(&header.root)?,
            header.count,
            hex_bytes(&header.digest)?,
            &bytes,
        )
        .map_err(|_| "block")?;
        let block = Poseidon2V8CanonicalBlock {
            height: header.height,
            hash,
            parent_hash: t.block_hash,
            action_bytes: actions.into_iter().map(<[u8]>::to_vec).collect(),
        };
        match self.mode {
            #[cfg(target_family = "wasm")]
            ScanMode::Thin | ScanMode::Compact => return Err(Error("invalid")),
            // The upstream launch projection is production-only. On the development
            // chain Standard and Enhanced use the development authority and verify proofs.
            // Standard still has its own view-only cache and cannot spend.
            #[cfg(all(feature = "testnet", target_family = "wasm"))]
            ScanMode::Enhanced | ScanMode::Standard | ScanMode::ResumeStandard => self
                .store
                .apply_private_spend_development_block(&block, &self.authority),
            #[cfg(not(all(feature = "testnet", target_family = "wasm")))]
            ScanMode::Enhanced => self
                .store
                .apply_private_spend_source_block(&block, &self.authority),
            #[cfg(all(target_family = "wasm", not(feature = "testnet")))]
            ScanMode::Standard | ScanMode::ResumeStandard => {
                // The launch projection supports additional routes. Restrict it to
                // SMZL rewards and PrivateSpend, as in the source verifier. SCALE
                // prefix: 48-byte ID, two u16 versions, u16 family and u16 route.
                if !block
                    .action_bytes
                    .iter()
                    .all(|a| matches!(a.get(52..56), Some([1, 0, 12 | 15, 0])))
                {
                    return Err(Error("scan"));
                }
                self.authority
                    .authorize_current(block.height)
                    .map_err(|_| "scan")?;
                self.store
                    .apply_poseidon2_v8_launch_canonical_block(&block, self.authority.context())
            }
        }
        .map_err(|_| "scan")?;
        self.cursor()
    }

    fn balance(&self) -> Result<Value> {
        self.complete()?;
        let b = self.store.private_spend_balance()?;
        let attempts = self.store.private_spend_attempts()?;
        let pending: Vec<_> = attempts
            .iter()
            .filter(|a| a.mined_in.is_none() && !a.inputs_consumed)
            .collect();
        let uncertain = attempts
            .iter()
            .filter(|a| {
                a.mined_in.is_none()
                    && !a.inputs_consumed
                    && a.status != PrivateSpendAttemptStatus::Submitted
            })
            .count();
        Ok(
            json!({"height":b.synced_height,"available":b.ordinary_available.atoms.to_string(),
            "reserved":b.ordinary_reserved.atoms.to_string(),"immature":b.immature_coinbase.atoms.to_string(),
            "notes":b.ordinary_available.notes,"maturity":b.next_maturity_height,"pending":pending.len(),"uncertain":uncertain,
            "attempt":pending.first().map(|a|hex::encode(a.id)),
            "included":attempts.iter().filter(|a|a.mined_in.is_some()).count()}),
        )
    }
}

pub fn handle(dir: &Storage, session: &mut Option<Session>, req: Request) -> Result<Value> {
    match req {
        Request::Hello => Ok(json!({"protocol":1})),
        Request::Open {
            mode,
            #[cfg(target_family = "wasm")]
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
            #[cfg(all(feature = "testnet", target_family = "wasm"))]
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
            let store = open_store(dir, mode, &backup, &password, &address)?;
            #[cfg(not(all(feature = "testnet", target_family = "wasm")))]
            store.initialize_private_spend_source_context(&authority)?;
            #[cfg(all(feature = "testnet", target_family = "wasm"))]
            store.initialize_private_spend_development_context(&authority)?;
            // A previous process could have stopped while proving. Only
            // unexportable preparations may be cancelled under the writer lock.
            for attempt in store.private_spend_attempts()? {
                if attempt.status == PrivateSpendAttemptStatus::Prepared {
                    store.cancel_private_spend_preparation(attempt.id)?;
                }
            }
            #[cfg(target_family = "wasm")]
            let thin = crate::thin::State::open(&store, ledger)?;
            let s = Session {
                #[cfg(target_family = "wasm")]
                thin,
                #[cfg(target_family = "wasm")]
                compact: None,
                mode,
                store,
                authority,
                target: (height, hex_bytes(&hash)?),
                partial: None,
                sent: None,
            };
            let cursor = s.cursor()?;
            *session = Some(s);
            Ok(cursor)
        }
        command => {
            let s = session.as_mut().ok_or("locked")?;
            #[cfg(target_family = "wasm")]
            if matches!(s.mode, ScanMode::Thin | ScanMode::Compact) {
                let thin = matches!(s.mode, ScanMode::Thin);
                let compact = !thin && s.sent.is_none();
                return match command {
                    Request::ScanKey if thin && s.sent.is_none() => crate::thin::scan_key(s),
                    Request::ThinSnapshot { snapshot } if thin && s.sent.is_none() => {
                        crate::thin::accept(s, snapshot)
                    }
                    Request::CompactResume { cache } if compact => crate::compact::resume(s, cache),
                    Request::CompactPage { page } if compact => crate::compact::page(s, page),
                    Request::CompactFinish if compact => crate::compact::finish(s),
                    Request::Balance => crate::thin::balance(s),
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
                };
            }
            match command {
                Request::Rewind if s.sent.is_none() && s.partial.is_none() => {
                    let height = s
                        .store
                        .poseidon2_v8_tip()?
                        .height
                        .checked_sub(1)
                        .ok_or("block")?;
                    let hash = s
                        .store
                        .poseidon2_v8_canonical_hash(height)?
                        .ok_or("block")?;
                    s.store.rollback_poseidon2_v8_to(height, hash)?;
                    s.cursor()
                }
                Request::Chunk {
                    header,
                    index,
                    data,
                } if s.sent.is_none() => s.chunk(header, index, &data),
                Request::Balance => {
                    #[cfg(target_family = "wasm")]
                    {
                        let mut balance = s.balance()?;
                        balance["otherPending"] = Value::Bool(s.thin.blocks_local_send(&s.store)?);
                        Ok(balance)
                    }
                    #[cfg(not(target_family = "wasm"))]
                    s.balance()
                }
                Request::Pay {
                    recipient,
                    amount,
                    fee,
                } if s.sent.is_none() && matches!(s.mode, ScanMode::Enhanced) => {
                    spend::pay(s, &recipient, &amount, &fee)
                }
                Request::Ack { hash } => {
                    let (id, expected) = s.sent.ok_or("invalid")?;
                    if hex_bytes::<48>(&hash)? != expected {
                        return Err(Error("uncertain"));
                    }
                    s.store.mark_private_spend_submitted(id, expected)?;
                    s.balance()
                }
                _ => Err(Error("invalid")),
            }
        }
    }
}

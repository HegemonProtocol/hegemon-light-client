//! The engine has no HTTP client. Chromium supplies public Compact pages.
//! Only the native reference wallet takes verified headers and action bodies.
#[cfg(target_family = "wasm")]
use crate::network::{Authority, Network};
#[cfg(not(target_family = "wasm"))]
use crate::{body::checked_actions, spend};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
#[cfg(not(target_family = "wasm"))]
use sha2::{Digest, Sha256};
#[cfg(target_family = "wasm")]
use std::cell::OnceCell;
#[cfg(not(target_family = "wasm"))]
use std::{io::Write, path::Path};
#[cfg(not(target_family = "wasm"))]
use wallet::private_spend_rpc::SourcePrivateSpendAuthority as Authority;
#[cfg(not(target_family = "wasm"))]
use wallet::Poseidon2V8CanonicalBlock;
use wallet::{store::PrivateSpendAttemptStatus, WalletStore};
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

#[cfg(target_family = "wasm")]
pub struct Binding {
    network: Network,
    proving: bool,
}

pub const GENESIS: &str = "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3";
pub(super) const MANIFEST: &[u8] = include_bytes!("../smzl.json");

#[cfg(not(target_family = "wasm"))]
const CHUNK: usize = 1024 * 1024;

pub fn hex_bytes<const N: usize>(s: &str) -> Result<[u8; N]> {
    let mut out = [0; N];
    hex::decode_to_slice(s.strip_prefix("0x").ok_or("invalid")?, &mut out)
        .map_err(|_| "invalid")?;
    Ok(out)
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    #[cfg(target_family = "wasm")]
    Hello {
        network: Network,
        proving: bool,
    },
    Open {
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
    CompactResume {
        cache: Option<String>,
    },
    #[cfg(target_family = "wasm")]
    CompactPage {
        page: String,
        count: u32,
    },
    #[cfg(target_family = "wasm")]
    CompactFinish,
    #[cfg(target_family = "wasm")]
    ReviewPending {
        confirm: Option<String>,
        #[serde(default)]
        dangerous: bool,
    },
    #[cfg(not(target_family = "wasm"))]
    Rewind,
    #[cfg(not(target_family = "wasm"))]
    Chunk {
        header: Header,
        index: usize,
        data: String,
    },
    #[cfg(not(target_family = "wasm"))]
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

#[cfg(not(target_family = "wasm"))]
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
    pub store: WalletStore,
    pub authority: Authority,
    pub(super) target: (u64, [u8; 32]),
    #[cfg(target_family = "wasm")]
    pub(super) payments: crate::payments::State,
    #[cfg(target_family = "wasm")]
    pub(super) compact: Option<crate::compact::State>,
    #[cfg(not(target_family = "wasm"))]
    partial: Option<(Header, Vec<u8>)>,
    pub sent: Option<([u8; 32], [u8; 48])>,
}

fn open_store(
    source: &Storage,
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
        WalletStore::open_browser(data, pass).map_err(|_| "password")?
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

    #[cfg(not(target_family = "wasm"))]
    pub fn complete(&self) -> Result<()> {
        let t = self.store.poseidon2_v8_tip()?;
        if self.partial.is_some() || (t.height, t.block_hash) != self.target {
            return Err(Error("incomplete"));
        }
        Ok(())
    }

    #[cfg(not(target_family = "wasm"))]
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
        self.store
            .apply_private_spend_source_block(&block, &self.authority)
            .map_err(|_| "scan")?;
        self.cursor()
    }

    #[cfg(not(target_family = "wasm"))]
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

pub fn handle(
    dir: &Storage,
    session: &mut Option<Session>,
    req: Request,
    #[cfg(target_family = "wasm")] binding: &OnceCell<Binding>,
) -> Result<Value> {
    match req {
        #[cfg(target_family = "wasm")]
        Request::Hello { network, proving } => {
            binding
                .set(Binding { network, proving })
                .map_err(|_| "network")?;
            Ok(json!({"protocol":2, "genesis":network.genesis(), "proving":proving}))
        }
        Request::Open {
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
            if session.is_some() || height > u32::MAX as u64 || (height == 0 && hash != genesis) {
                return Err(Error("network"));
            }
            #[cfg(target_family = "wasm")]
            let authority = binding.get().ok_or("network")?.network.verify(
                &genesis,
                config,
                &parameters,
                height,
            )?;
            #[cfg(not(target_family = "wasm"))]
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
            #[cfg(not(target_family = "wasm"))]
            store.initialize_private_spend_source_context(&authority)?;
            #[cfg(target_family = "wasm")]
            authority.initialize(&store)?;
            // A previous process could have stopped while proving. Only
            // unexportable preparations may be cancelled under the writer lock.
            for attempt in store.private_spend_attempts()? {
                if attempt.status == PrivateSpendAttemptStatus::Prepared {
                    store.cancel_private_spend_preparation(attempt.id)?;
                }
            }
            #[cfg(target_family = "wasm")]
            let payments = crate::payments::State::open(&store, authority.network(), ledger)?;
            let s = Session {
                #[cfg(target_family = "wasm")]
                payments,
                #[cfg(target_family = "wasm")]
                compact: None,
                store,
                authority,
                target: (height, hex_bytes(&hash)?),
                #[cfg(not(target_family = "wasm"))]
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
            {
                if matches!(command, Request::Pay { .. } | Request::Ack { .. })
                    && !binding.get().ok_or("network")?.proving
                {
                    return Err(Error("unauthorized"));
                }
                let compact = s.sent.is_none();
                return match command {
                    Request::CompactResume { cache } if compact => crate::compact::resume(s, cache),
                    Request::CompactPage { page, count } if compact => {
                        crate::compact::page(s, page, count)
                    }
                    Request::CompactFinish if compact => crate::compact::finish(s),
                    Request::ReviewPending { confirm, dangerous }
                        if compact && !binding.get().ok_or("network")?.proving =>
                    {
                        crate::payments::review_pending(s, confirm, dangerous)
                    }
                    Request::Pay {
                        recipient,
                        amount,
                        fee,
                    } if s.sent.is_none() => crate::payments::pay(s, &recipient, &amount, &fee),
                    Request::Ack { hash } => {
                        let (_, expected) = s.sent.ok_or("invalid")?;
                        if hex_bytes::<48>(&hash)? != expected {
                            return Err(Error("uncertain"));
                        }
                        crate::payments::ack(s, expected)
                    }
                    _ => Err(Error("invalid")),
                };
            }
            #[cfg(not(target_family = "wasm"))]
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
                Request::Balance => s.balance(),
                Request::Pay {
                    recipient,
                    amount,
                    fee,
                } if s.sent.is_none() => spend::pay(s, &recipient, &amount, &fee),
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

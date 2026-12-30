//! In-memory public index. The loopback HTTP adapter sends one JSON request
//! per line over private pipes. No secrets in arguments, files or diagnostics.
#[path = "../../../src/body.rs"]
mod body;
#[path = "../../../src/compact_wire.rs"]
mod compact;
#[path = "thin-index/pages.rs"]
mod pages;
#[path = "../../../src/thin_wire.rs"]
mod wire;

use base64::{engine::general_purpose::STANDARD, Engine};
use codec::Encode;
use protocol_shielded_pool::private_spend_transport as transport;
use serde::Deserialize;
use std::{
    collections::VecDeque,
    io::{self, BufRead, Write},
};
use synthetic_crypto::{
    ml_kem::MlKemSecretKey,
    private_note_encryption::{PrivateNoteCiphertextRef, PrivateNoteContext},
};
use transaction_circuit::{
    private_spend::{relation_digest, Digest},
    smallwood_poseidon2_v8_coinbase::{
        poseidon2_v8_default_note_nodes as defaults, poseidon2_v8_note_tree_compress as compress,
    },
};
use wallet::poseidon2_v8_sync::{
    poseidon2_v8_reward_notes_from_canonical_action, project_private_spend_candidate_action,
};
use wire::{Candidate, Output, Snapshot, FORMAT, MAX_BYTES};
use zeroize::Zeroizing;

#[cfg(feature = "testnet")]
const GENESIS: &str = "0x4a815cc3651a6c042e6b088b7aaeba73eb9328792cd8bb242a909e1eab99c279";
#[cfg(feature = "testnet")]
const CHAIN: &str = "0xc76f13d908fd004f83314f759ac46ac5cb8ecb66a558fdc8d4d2f013e87bfe86";
#[cfg(not(feature = "testnet"))]
const GENESIS: &str = "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3";
#[cfg(not(feature = "testnet"))]
const CHAIN: &str = "0x6ff3d5d269d67175f7572bda1ee0e12bd3c3e2859f6a57a8f6688e52f9a8f11c";
type Result<T> = std::result::Result<T, ()>;
fn bytes<const N: usize>(s: &str) -> Result<[u8; N]> {
    let mut data = [0; N];
    hex::decode_to_slice(s.strip_prefix("0x").ok_or(())?, &mut data).map_err(|_| ())?;
    Ok(data)
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    Append {
        height: u32,
        hash: String,
        parent: String,
        root: String,
        count: u32,
        digest: String,
        body: String,
    },
    Scan {
        height: u32,
        hash: String,
        key: String,
        recipient: String,
        #[serde(default, rename = "fromHeight")]
        from_height: u32,
    },
    Checkpoint,
    Restore {
        height: u32,
        hash: String,
        data: Option<String>,
    },
    Reset,
}

#[derive(Encode, codec::Decode, codec::DecodeWithMemTracking)]
struct Entry {
    height: u32,
    block: [u8; 32],
    commitment: Digest,
    output: Output,
    #[codec(skip)]
    position: Option<u32>,
}

struct Index {
    page: pages::Cursor,
    height: u32,
    hash: [u8; 32],
    outputs: Vec<Entry>,
    rewards: VecDeque<usize>,
    spends: Vec<([u8; 48], [Digest; 2])>,
    levels: [Vec<Digest>; 33],
    empty: [Digest; 33],
    relation: [u8; 48],
    chain: [u8; 32],
}

impl Index {
    fn new() -> Self {
        Self {
            page: pages::Cursor::default(),
            height: 0,
            hash: bytes(GENESIS).unwrap(),
            outputs: Vec::new(),
            rewards: VecDeque::new(),
            spends: Vec::new(),
            levels: std::array::from_fn(|_| Vec::new()),
            empty: defaults(),
            relation: relation_digest()[..48].try_into().unwrap(),
            chain: bytes(CHAIN).unwrap(),
        }
    }
    fn insert(&mut self, index: usize) -> Result<()> {
        let mut i = self.levels[0].len();
        let entry = &mut self.outputs[index];
        entry.position = Some(i.try_into().map_err(|_| ())?);
        let mut node = entry.commitment;
        self.levels[0].push(node);
        self.page.inserted.push(index.try_into().map_err(|_| ())?);
        for level in 0..32 {
            node = if i & 1 == 0 {
                compress(node, self.empty[level])
            } else {
                compress(self.levels[level][i - 1], node)
            };
            i >>= 1;
            let parent = &mut self.levels[level + 1];
            if i == parent.len() {
                parent.push(node)
            } else {
                parent[i] = node
            }
        }
        Ok(())
    }
    fn witness(&self, pos: u32) -> [Digest; 32] {
        std::array::from_fn(|level| {
            self.levels[level]
                .get(((pos as usize) >> level) ^ 1)
                .copied()
                .unwrap_or(self.empty[level])
        })
    }
    fn scan(&self, key: &MlKemSecretKey, recipient: [u8; 32], from_height: u32) -> Result<String> {
        let mut snapshot = Snapshot {
            format: FORMAT,
            height: self.height,
            hash: self.hash,
            root: self.levels[32].first().copied().unwrap_or(self.empty[32]),
            leaves: self.levels[0].len() as u64,
            matches: vec![],
            spends: vec![],
        };
        let mut size = 128 + self.spends.len() * 160;
        if size > MAX_BYTES {
            return Err(());
        }
        // Appends are in creation order, including rewards awaiting maturity.
        // All positions and paths still refer to the complete canonical tree.
        let start = self
            .outputs
            .partition_point(|entry| entry.height < from_height);
        for entry in &self.outputs[start..] {
            let found = match &entry.output {
                Output::Reward(note) => note.recipient_key.encode() == recipient,
                Output::Transfer { slot, ciphertext } => {
                    let ctx = PrivateNoteContext::new(
                        self.relation,
                        self.chain,
                        *slot,
                        entry.commitment.encode().try_into().map_err(|_| ())?,
                    )
                    .map_err(|_| ())?;
                    PrivateNoteCiphertextRef::from_bytes_exact(ciphertext)
                        .map_err(|_| ())?
                        .decrypt(key, &ctx)
                        .is_ok()
                }
            };
            if found {
                let candidate = Candidate {
                    height: entry.height,
                    block: entry.block,
                    commitment: entry.commitment,
                    output: entry.output.clone(),
                    witness: entry.position.map(|pos| (pos, self.witness(pos))),
                };
                size += candidate.encoded_size();
                if size > MAX_BYTES {
                    return Err(());
                }
                snapshot.matches.push(candidate);
            }
        }
        snapshot.spends.clone_from(&self.spends);
        let raw = snapshot.encode();
        if raw.len() > MAX_BYTES {
            return Err(());
        }
        Ok(STANDARD.encode(raw))
    }
    fn apply(&mut self, cmd: Command, project: bool) -> Result<String> {
        match cmd {
            Command::Checkpoint if !project => return self.checkpoint(),
            Command::Checkpoint => return Err(()),
            Command::Restore { height, hash, data } => {
                self.restore(height, bytes(&hash)?, data, project)?
            }
            Command::Reset => {
                *self = Self::new();
            }
            Command::Scan {
                height,
                hash,
                key,
                recipient,
                from_height,
            } if !project => {
                let encoded = Zeroizing::new(key);
                if from_height > height
                    || height != self.height
                    || bytes::<32>(&hash)? != self.hash
                    || encoded.len() != 4224
                {
                    return Err(());
                }
                let secret = Zeroizing::new(STANDARD.decode(encoded.as_bytes()).map_err(|_| ())?);
                return self.scan(
                    &MlKemSecretKey::from_bytes(&secret).map_err(|_| ())?,
                    bytes(&recipient)?,
                    from_height,
                );
            }
            Command::Scan { .. } => return Err(()),
            Command::Append {
                height,
                hash,
                parent,
                root,
                count,
                digest,
                body,
            } => {
                let hash = bytes(&hash)?;
                if self.height.checked_add(1) != Some(height)
                    || bytes::<32>(&parent)? != self.hash
                    || hash == [0; 32]
                {
                    return Err(());
                }
                self.begin_page();
                let data = STANDARD.decode(body).map_err(|_| ())?;
                let actions = body::checked_actions(bytes(&root)?, count, bytes(&digest)?, &data)
                    .map_err(|_| ())?;
                let ctx =
                    transport::ExpectedContext::new(self.chain, self.relation).map_err(|_| ())?;
                let mut block = compact::Block {
                    hash,
                    rewards: vec![],
                    transfers: vec![],
                };
                for a in actions {
                    match a.get(52..56) {
                        Some([1, 0, 12, 0]) => {
                            for note in poseidon2_v8_reward_notes_from_canonical_action(a)
                                .map_err(|_| ())?
                                .ok_or(())?
                            {
                                if project {
                                    block.rewards.push((note.commitment, note.opening));
                                    continue;
                                }
                                self.rewards.push_back(self.outputs.len());
                                self.outputs.push(Entry {
                                    height,
                                    block: hash,
                                    commitment: note.commitment,
                                    output: Output::Reward(note.opening),
                                    position: None,
                                });
                            }
                        }
                        Some([1, 0, 15, 0]) => {
                            let (id, carrier) =
                                project_private_spend_candidate_action(a).map_err(|_| ())?;
                            let d = transport::decode_exact(ctx, &carrier).map_err(|_| ())?;
                            if project {
                                block.transfers.push(compact::Transfer {
                                    id,
                                    nullifiers: d.public.nullifiers,
                                    commitments: d.public.commitments,
                                    ciphertexts: std::array::from_fn(|slot| {
                                        d.ciphertexts[slot].to_vec()
                                    }),
                                });
                                continue;
                            }
                            self.spends.push((id, d.public.nullifiers));
                            for slot in 0..2 {
                                let index = self.outputs.len();
                                self.outputs.push(Entry {
                                    height,
                                    block: hash,
                                    commitment: d.public.commitments[slot],
                                    output: Output::Transfer {
                                        slot: slot as u8,
                                        ciphertext: d.ciphertexts[slot].to_vec(),
                                    },
                                    position: None,
                                });
                                self.insert(index)?;
                            }
                        }
                        _ => return Err(()),
                    }
                }
                if project {
                    self.height = height;
                    self.hash = hash;
                    return Ok(STANDARD.encode(block.encode()));
                }
                // Newly mature rewards follow the block's private outputs.
                while let Some(&i) = self.rewards.front() {
                    if protocol_versioning::coinbase_release_height(self.outputs[i].height as u64)
                        != Some(height as u64)
                    {
                        break;
                    }
                    self.rewards.pop_front();
                    self.insert(i)?;
                }
                self.height = height;
                self.hash = hash;
            }
        }
        Ok(String::new())
    }
}

fn main() -> io::Result<()> {
    let project = std::env::args().nth(1).as_deref() == Some("--compact");
    let mut index = Index::new();
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let text = Zeroizing::new(line?);
        let cmd = serde_json::from_str::<Command>(&text);
        let writing = matches!(cmd, Ok(Command::Append { .. } | Command::Restore { .. }));
        match cmd
            .map_err(|_| ())
            .and_then(|request| index.apply(request, project))
        {
            Ok(data) => writeln!(out, "ok{data}")?,
            Err(_) => {
                // An interrupted append must never expose a partial index.
                if writing {
                    index = Index::new()
                }
                writeln!(out, "error")?
            }
        }
        out.flush()?;
    }
    Ok(())
}

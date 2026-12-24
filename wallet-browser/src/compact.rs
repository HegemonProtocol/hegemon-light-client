//! Local discovery from unverified public records. A cursor is encrypted
//! under a separate per-wallet and per-network key. It cannot be imported as
//! a verified wallet state or as a payment journal.
use super::{
    compact_wire::Block,
    payments::{accept_snapshot, canonical, local_cipher},
    session::{hex_bytes, Session},
    thin_wire::{Candidate, Output, Snapshot, FORMAT},
    Error, Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chacha20poly1305::{
    aead::{Aead, AeadCore, OsRng},
    ChaCha20Poly1305,
};
use codec::{Decode, DecodeWithMemLimit, DecodeWithMemTracking, Encode};
use rayon::prelude::*;
use serde_json::{json, Value};
use std::collections::VecDeque;
use synthetic_crypto::private_note_encryption::{PrivateNoteCiphertextRef, PrivateNoteContext};
use transaction_circuit::{
    private_spend::{relation_digest, Digest},
    smallwood_poseidon2_v8_coinbase::{
        poseidon2_v8_default_note_nodes as defaults, poseidon2_v8_note_tree_compress as compress,
    },
};
use zeroize::Zeroizing;

const MAX_PAGE: usize = 4 << 20;
const MAX_CACHE: usize = 32 << 20;
const TREE_FORMAT: &[u8; 8] = b"HGCTREE1";

#[derive(Encode, Decode, DecodeWithMemTracking)]
struct Tree {
    root: Digest,
    paths: Vec<Option<[Digest; 32]>>,
}

#[derive(Encode, Decode, DecodeWithMemTracking)]
struct Owned {
    height: u32,
    block: [u8; 32],
    commitment: Digest,
    output: Output,
    position: Option<u32>,
}

#[derive(Default, Encode, Decode, DecodeWithMemTracking)]
pub(super) struct State {
    height: u32,
    hash: [u8; 32],
    leaves: Vec<Digest>,
    // A reward gets its position only when it enters the spendable tree.
    pending: VecDeque<(u32, Digest, Option<u32>)>,
    matches: Vec<Owned>,
    spends: Vec<([u8; 48], [Digest; 2])>,
    // Preserve the old SCALE prefix. Only seal() appends the versioned
    // tree to the same authenticated plaintext as the cursor.
    #[codec(skip)]
    tree: Option<Tree>,
}

impl State {
    fn cursor(&self) -> Value {
        json!({"height":self.height,"hash":format!("0x{}",hex::encode(self.hash))})
    }

    fn restore(s: &Session, cache: String) -> Result<Self> {
        if cache.len() > MAX_CACHE.div_ceil(3) * 4 {
            return Err(Error("storage"));
        }
        let data = STANDARD.decode(cache).map_err(|_| "storage")?;
        if data.len() > MAX_CACHE {
            return Err(Error("storage"));
        }
        let (nonce, body) = data.split_at_checked(12).ok_or("storage")?;
        let opened = Zeroizing::new(
            local_cipher(&s.store, s.authority.network().cache_domain())?
                .decrypt(nonce.into(), body)
                .map_err(|_| "storage")?,
        );
        let mut bytes = opened.as_slice();
        let mut state =
            Self::decode_with_mem_limit(&mut bytes, MAX_CACHE * 2).map_err(|_| "storage")?;
        if !bytes.is_empty() {
            bytes = bytes.strip_prefix(TREE_FORMAT).ok_or("storage")?;
            let tree =
                Tree::decode_with_mem_limit(&mut bytes, MAX_CACHE * 2).map_err(|_| "storage")?;
            if !bytes.is_empty()
                || !canonical(&tree.root)
                || tree.paths.len() != state.matches.len()
                || state.matches.iter().zip(&tree.paths).any(|(item, path)| {
                    item.position.is_some() != path.is_some()
                        || item.position.is_some_and(|pos| {
                            state.leaves.get(pos as usize) != Some(&item.commitment)
                        })
                })
            {
                return Err(Error("storage"));
            }
            state.tree = Some(tree);
        }
        Ok(state)
    }

    fn seal(&self, s: &Session, tree: Option<&Tree>) -> Result<String> {
        let mut plain = Zeroizing::new(self.encode());
        if plain.len() + 28 > MAX_CACHE {
            return Err(Error("storage"));
        }
        // A wallet near the size limit can still resume from its leaves.
        if let Some(tree) = tree {
            if plain.len() + TREE_FORMAT.len() + tree.encoded_size() + 28 <= MAX_CACHE {
                plain.extend_from_slice(TREE_FORMAT);
                tree.encode_to(&mut *plain);
            }
        }
        let nonce = ChaCha20Poly1305::generate_nonce(&mut OsRng);
        let mut data = nonce.to_vec();
        data.extend(
            local_cipher(&s.store, s.authority.network().cache_domain())?
                .encrypt(&nonce, plain.as_slice())
                .map_err(|_| "storage")?,
        );
        Ok(STANDARD.encode(data))
    }

    // Compute all paths in one traversal. The server supplies neither a
    // wallet-specific witness nor a list of which outputs are ours.
    fn build_tree(&self) -> Tree {
        let empty = defaults();
        let mut paths: Vec<_> = self
            .matches
            .iter()
            .map(|m| m.position.map(|_| [[0; 7]; 32]))
            .collect();
        let mut parents;
        let mut nodes = self.leaves.as_slice();
        for level in 0..32 {
            for (item, path) in self.matches.iter().zip(&mut paths) {
                if let (Some(pos), Some(path)) = (item.position, path) {
                    path[level] = nodes
                        .get(((pos as usize) >> level) ^ 1)
                        .copied()
                        .unwrap_or(empty[level]);
                }
            }
            let parent =
                |pair: &[Digest]| compress(pair[0], pair.get(1).copied().unwrap_or(empty[level]));
            parents = if nodes.len() >= 512 && rayon::current_num_threads() > 1 {
                nodes.par_chunks(2).map(parent).collect::<Vec<_>>()
            } else {
                nodes.chunks(2).map(parent).collect()
            };
            nodes = &parents;
        }
        Tree {
            root: nodes.first().copied().unwrap_or(empty[32]),
            paths,
        }
    }

    fn into_snapshot(self, tree: Tree) -> Snapshot {
        let matches = self
            .matches
            .into_iter()
            .zip(tree.paths)
            .map(|(m, path)| Candidate {
                height: m.height,
                block: m.block,
                commitment: m.commitment,
                output: m.output,
                witness: m.position.zip(path),
            })
            .collect();
        Snapshot {
            format: FORMAT,
            height: self.height,
            hash: self.hash,
            root: tree.root,
            leaves: self.leaves.len() as u64,
            matches,
            spends: self.spends,
        }
    }
}

pub(super) fn resume(s: &mut Session, cache: Option<String>) -> Result<Value> {
    // A broken optional cursor must never prevent a fresh scan, or affect
    // the separate, mandatory payment reservations.
    let state = cache
        .and_then(|x| State::restore(s, x).ok())
        .unwrap_or(State {
            hash: hex_bytes(s.authority.network().genesis())?,
            ..Default::default()
        });
    let cursor = state.cursor();
    s.compact = Some(state);
    Ok(cursor)
}

// Validate the public descriptors before dispatch. The indexed Rayon map
// returns one bit per output in block, transfer and slot order. Only the
// borrowed decryption key enters the pool, never the session or cursor.
fn trial_matches(
    blocks: &[Block],
    chain: [u8; 32],
    key: &synthetic_crypto::ml_kem::MlKemSecretKey,
) -> Result<Vec<bool>> {
    let relation = relation_digest()[..48].try_into().unwrap();
    let mut trials = Vec::new();
    for tx in blocks.iter().flat_map(|block| &block.transfers) {
        for (i, ciphertext) in tx.ciphertexts.iter().enumerate() {
            let commitment = tx.commitments[i];
            if !canonical(&commitment) {
                return Err(Error("compact"));
            }
            let ctx = PrivateNoteContext::new(
                relation,
                chain,
                i as u8,
                commitment.encode().try_into().map_err(|_| "compact")?,
            )
            .map_err(|_| "compact")?;
            let note =
                PrivateNoteCiphertextRef::from_bytes_exact(ciphertext).map_err(|_| "compact")?;
            trials.push((note, ctx));
        }
    }
    Ok(trials
        .into_par_iter()
        .map(|(note, ctx)| note.decrypt(key, &ctx).is_ok())
        .collect())
}

pub(super) fn page(s: &mut Session, page: String, requested: u32) -> Result<Value> {
    if page.len() > MAX_PAGE.div_ceil(3) * 4 {
        return Err(Error("compact"));
    }
    let raw = STANDARD.decode(page).map_err(|_| "compact")?;
    // Consume the cursor until the entire page has passed validation.
    // A truncated page must not leave a usable partial state behind.
    let mut state = s.compact.take().ok_or("compact")?;
    if raw.len() < 76
        || raw.len() > MAX_PAGE
        || &raw[..4] != b"HGC1"
        || raw[4..36] != hex_bytes::<32>(s.authority.network().genesis())?
        || raw[36..68] != state.hash
    {
        return Err(Error("compact"));
    }
    let start = u32::from_le_bytes(raw[68..72].try_into().unwrap());
    let count = u32::from_le_bytes(raw[72..76].try_into().unwrap());
    if state.height.checked_add(1) != Some(start)
        || !(1..=256).contains(&requested)
        || !(1..=requested).contains(&count)
        || u64::from(state.height) + u64::from(count) > s.target.0
    {
        return Err(Error("compact"));
    }
    // Every new page may change paths or mature a reward.
    state.tree = None;
    let mut data = &raw[76..];
    let keys = s.store.derived_keys()?.ok_or("locked")?;
    let address = keys.poseidon2_v8_address(0)?;
    let tag = keys.poseidon2_v8_recipient_words(0)?;
    let chain = s.authority.context().chain_id();
    let mut blocks = Vec::with_capacity(count as usize);
    let mut previous = state.hash;
    for _ in 0..count {
        let block = Block::decode_with_mem_limit(&mut data, MAX_PAGE * 4).map_err(|_| "compact")?;
        if block.hash == [0; 32]
            || block.hash == previous
            || block
                .rewards
                .iter()
                .any(|(commitment, _)| !canonical(commitment))
        {
            return Err(Error("compact"));
        }
        previous = block.hash;
        blocks.push(block);
    }
    if !data.is_empty() {
        return Err(Error("compact"));
    }
    drop(raw);
    let mut matches = trial_matches(&blocks, chain, address.secret_key())?.into_iter();
    // Reward indices, leaf positions and pending releases depend on all
    // preceding outputs. Apply them only in the original page order.
    for block in blocks {
        state.height += 1;
        let height = state.height;
        state.hash = block.hash;
        for (commitment, note) in block.rewards {
            let owned = if note.recipient_key == tag {
                let i = state.matches.len() as u32;
                state.matches.push(Owned {
                    height,
                    block: state.hash,
                    commitment,
                    output: Output::Reward(note),
                    position: None,
                });
                Some(i)
            } else {
                None
            };
            state.pending.push_back((height, commitment, owned));
        }
        for tx in block.transfers {
            state.spends.push((tx.id, tx.nullifiers));
            for (i, ciphertext) in tx.ciphertexts.into_iter().enumerate() {
                let slot = i as u8;
                let commitment = tx.commitments[i];
                let position = Some(state.leaves.len() as u32);
                state.leaves.push(commitment);
                if matches.next().ok_or("compact")? {
                    state.matches.push(Owned {
                        height,
                        block: state.hash,
                        commitment,
                        output: Output::Transfer { slot, ciphertext },
                        position,
                    });
                }
            }
        }
        while let Some(&(created, commitment, owned)) = state.pending.front() {
            if protocol_versioning::coinbase_release_height(created as u64) != Some(height as u64) {
                break;
            }
            state.pending.pop_front();
            if let Some(i) = owned {
                state.matches[i as usize].position = Some(state.leaves.len() as u32);
            }
            state.leaves.push(commitment);
        }
    }
    if matches.next().is_some() || state.encoded_size() > MAX_CACHE - 28 {
        return Err(Error("compact"));
    }
    let mut cursor = state.cursor();
    // An intermediate page can resume discovery, but cannot create an
    // inventory. Only finish() can publish the final page and its paths.
    if u64::from(state.height) < s.target.0 {
        cursor["cache"] = Value::String(state.seal(s, None)?);
    }
    s.compact = Some(state);
    Ok(cursor)
}

pub(super) fn finish(s: &mut Session, receipts: &[String]) -> Result<Value> {
    let mut state = s.compact.take().ok_or("compact")?;
    if (state.height as u64, state.hash) != s.target {
        return Err(Error("compact"));
    }
    let (tree, cache) = match state.tree.take() {
        Some(tree) => (tree, Value::Null),
        None => {
            let tree = state.build_tree();
            let cache = state.seal(s, Some(&tree))?;
            (tree, Value::String(cache))
        }
    };
    // Even an authenticated hit must pass ownership, witness, maturity,
    // nullifier and payment reservation checks against the current session.
    let mut result = accept_snapshot(s, state.into_snapshot(tree), receipts)?;
    result["cache"] = cache;
    Ok(result)
}

//! Local discovery from unverified public records. A cursor is encrypted
//! under a separate per-wallet and per-network key. It cannot be imported as
//! a verified wallet state or as a payment journal.
use super::{
    compact_wire::Block,
    payments::{accept_snapshot, canonical, local_cipher},
    session::{hex_bytes, Session, GENESIS},
    thin_wire::{Candidate, Output, Snapshot, FORMAT},
    Error, Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chacha20poly1305::{
    aead::{Aead, AeadCore, OsRng},
    ChaCha20Poly1305,
};
use codec::{Decode, DecodeWithMemLimit, DecodeWithMemTracking, Encode};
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

#[cfg(not(feature = "testnet"))]
const DOMAIN: &str = "hegemon.smzl.compact.cursor.v1";
#[cfg(feature = "testnet")]
const DOMAIN: &str = "hegemon.testnet.4a815cc3.compact.cursor.v1";
const MAX_PAGE: usize = 4 << 20;
const MAX_CACHE: usize = 32 << 20;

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
        let (nonce, body) = data.split_at_checked(12).ok_or("storage")?;
        let opened = Zeroizing::new(
            local_cipher(&s.store, DOMAIN)?
                .decrypt(nonce.into(), body)
                .map_err(|_| "storage")?,
        );
        let mut bytes = opened.as_slice();
        let state =
            Self::decode_with_mem_limit(&mut bytes, MAX_CACHE * 2).map_err(|_| "storage")?;
        if !bytes.is_empty() {
            return Err(Error("storage"));
        }
        Ok(state)
    }

    fn seal(&self, s: &Session) -> Result<String> {
        let plain = Zeroizing::new(self.encode());
        if plain.len() + 28 > MAX_CACHE {
            return Err(Error("storage"));
        }
        let nonce = ChaCha20Poly1305::generate_nonce(&mut OsRng);
        let mut data = nonce.to_vec();
        data.extend(
            local_cipher(&s.store, DOMAIN)?
                .encrypt(&nonce, plain.as_slice())
                .map_err(|_| "storage")?,
        );
        Ok(STANDARD.encode(data))
    }

    // Compute all paths in one traversal. The server supplies neither a
    // wallet-specific witness nor a list of which outputs are ours.
    fn into_snapshot(self) -> Snapshot {
        let empty = defaults();
        let mut matches: Vec<_> = self
            .matches
            .into_iter()
            .map(|m| Candidate {
                height: m.height,
                block: m.block,
                commitment: m.commitment,
                output: m.output,
                witness: m.position.map(|pos| (pos, [[0; 7]; 32])),
            })
            .collect();
        let leaves = self.leaves.len() as u64;
        let mut nodes = self.leaves;
        for level in 0..32 {
            for item in &mut matches {
                if let Some((pos, path)) = &mut item.witness {
                    path[level] = nodes
                        .get(((*pos as usize) >> level) ^ 1)
                        .copied()
                        .unwrap_or(empty[level]);
                }
            }
            nodes = nodes
                .chunks(2)
                .map(|pair| compress(pair[0], pair.get(1).copied().unwrap_or(empty[level])))
                .collect();
        }
        Snapshot {
            format: FORMAT,
            height: self.height,
            hash: self.hash,
            root: nodes.first().copied().unwrap_or(empty[32]),
            leaves,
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
            hash: hex_bytes(GENESIS)?,
            ..Default::default()
        });
    let cursor = state.cursor();
    s.compact = Some(state);
    Ok(cursor)
}

pub(super) fn page(s: &mut Session, page: String) -> Result<Value> {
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
        || raw[4..36] != hex_bytes::<32>(GENESIS)?
        || raw[36..68] != state.hash
    {
        return Err(Error("compact"));
    }
    let start = u32::from_le_bytes(raw[68..72].try_into().unwrap());
    let count = u32::from_le_bytes(raw[72..76].try_into().unwrap());
    if state.height.checked_add(1) != Some(start)
        || !(1..=256).contains(&count)
        || u64::from(state.height) + u64::from(count) > s.target.0
    {
        return Err(Error("compact"));
    }
    let mut data = &raw[76..];
    let keys = s.store.derived_keys()?.ok_or("locked")?;
    let address = keys.poseidon2_v8_address(0)?;
    let tag = keys.poseidon2_v8_recipient_words(0)?;
    let chain = s.authority.context().chain_id();
    let relation = relation_digest()[..48].try_into().unwrap();
    for _ in 0..count {
        let block = Block::decode_with_mem_limit(&mut data, MAX_PAGE * 4).map_err(|_| "compact")?;
        if block.hash == [0; 32] || block.hash == state.hash {
            return Err(Error("compact"));
        }
        state.height += 1;
        let height = state.height;
        state.hash = block.hash;
        for (commitment, note) in block.rewards {
            if !canonical(&commitment) {
                return Err(Error("compact"));
            }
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
                if !canonical(&commitment) {
                    return Err(Error("compact"));
                }
                let position = Some(state.leaves.len() as u32);
                state.leaves.push(commitment);
                let ctx = PrivateNoteContext::new(
                    relation,
                    chain,
                    slot,
                    commitment.encode().try_into().map_err(|_| "compact")?,
                )
                .map_err(|_| "compact")?;
                if PrivateNoteCiphertextRef::from_bytes_exact(&ciphertext)
                    .map_err(|_| "compact")?
                    .decrypt(address.secret_key(), &ctx)
                    .is_ok()
                {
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
    if !data.is_empty() || state.encoded_size() > MAX_CACHE - 28 {
        return Err(Error("compact"));
    }
    let cursor = state.cursor();
    s.compact = Some(state);
    Ok(cursor)
}

pub(super) fn finish(s: &mut Session) -> Result<Value> {
    let state = s.compact.take().ok_or("compact")?;
    if (state.height as u64, state.hash) != s.target {
        return Err(Error("compact"));
    }
    let cache = state.seal(s)?;
    let mut result = accept_snapshot(s, state.into_snapshot())?;
    result["cache"] = Value::String(cache);
    Ok(result)
}

//! Shared SCALE wire format for the thin index and private WASM worker.
//! Every field in a reply can be obtained from the public chain. Only the
//! selection of encrypted outputs is private. Never serialize a wallet here.
use codec::{Decode, DecodeWithMemTracking, Encode};
use protocol_shielded_pool::poseidon2_v8_coinbase::Poseidon2V8CoinbaseNoteOpening;
use transaction_circuit::private_spend::Digest;

pub const FORMAT: [u8; 8] = *b"HGTHIN01";
#[cfg(not(target_family = "wasm"))]
pub const MAX_BYTES: usize = 8 << 20;

#[derive(Clone, Encode, Decode, DecodeWithMemTracking)]
pub enum Output {
    Reward(Poseidon2V8CoinbaseNoteOpening),
    Transfer { slot: u8, ciphertext: Vec<u8> },
}

#[derive(Encode, Decode, DecodeWithMemTracking)]
pub struct Candidate {
    pub height: u32,
    pub block: [u8; 32],
    pub commitment: Digest,
    pub output: Output,
    // Missing only for a still-immature reward.
    pub witness: Option<(u32, [Digest; 32])>,
}

#[derive(Encode, Decode, DecodeWithMemTracking)]
pub struct Snapshot {
    pub format: [u8; 8],
    pub height: u32,
    pub hash: [u8; 32],
    pub root: Digest,
    pub leaves: u64,
    pub matches: Vec<Candidate>,
    // Canonical public action IDs and published nullifiers. The scanner
    // does not receive any locally computed nullifiers.
    pub spends: Vec<([u8; 48], [Digest; 2])>,
}

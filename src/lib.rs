//! A small browser boundary around the pinned native Hegemon PoW verifier.
//! Only the local chain store supplies a parent. RPC data never supplies a checkpoint.

mod actions;
mod body;
#[cfg(not(feature = "native-vectors"))]
mod checkpoint;
#[cfg(target_arch = "wasm32")]
mod wasm;

use consensus_light_client as lc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

type Result<T> = std::result::Result<T, String>;

// Pauli-Group/Hegemon v0.12.0, config/mainnet/0.12/smzl{,.pins}.json.
// The release artifact has no network switch or RPC-configurable anchor.
#[cfg(not(feature = "native-vectors"))]
mod network {
    pub const CHAIN_ID: [u8; 32] = consensus_light_client::SMZL_CHAIN_ID;
    pub const GENESIS: &str = "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3";
    pub const GENESIS_MS: u64 = 1_797_606_000_000;
    pub const INITIAL_BITS: u32 = 0x1903130f;
}
#[cfg(feature = "native-vectors")]
#[path = "../tests/fixtures/network.rs"]
mod network;
use network::*;

const MAX_ACTIONS: u32 = 10_000;

fn bytes<const N: usize>(s: &str) -> Result<[u8; N]> {
    let mut out = [0; N];
    let raw = s.strip_prefix("0x").ok_or("Missing hex prefix")?;
    hex::decode_to_slice(raw, &mut out).map_err(|_| format!("Expected {N} bytes of hex"))?;
    Ok(out)
}

fn hex0x(data: impl AsRef<[u8]>) -> String {
    format!("0x{}", hex::encode(data))
}

fn consensus_error(error: lc::LightClientError) -> String {
    format!("Consensus check failed ({error:?})")
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Tip {
    height: u32,
    hash: String,
    timestamp_ms: u64,
    pow_bits: u32,
    work: String,
    supply: String,
    action_root: Option<String>,
    parent_hash: Option<String>,
    mmr_root: String,
    tx_count: u32,
    // Includes this tip. The child commits to these peaks.
    peaks: Vec<String>,
}

fn genesis() -> Tip {
    Tip {
        height: 0,
        hash: GENESIS.into(),
        timestamp_ms: GENESIS_MS,
        pow_bits: INITIAL_BITS,
        work: hex0x(lc::zero_work()),
        supply: "0".into(),
        action_root: None,
        parent_hash: None,
        mmr_root: hex0x(lc::empty_header_mmr_root()),
        tx_count: 0,
        peaks: vec![GENESIS.into()],
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    number: String,
    chain_id: String,
    rules_hash: String,
    parent_hash: String,
    state_root: String,
    kernel_root: String,
    nullifier_root: String,
    da_root: String,
    extrinsics_root: String,
    message_root: String,
    message_count: u32,
    header_mmr_root: String,
    header_mmr_len: u64,
    pow_bits: u32,
    mining_version: u32,
    nonce: String,
    cumulative_work: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    header: Header,
    hash: String,
    timestamp_ms: u64,
    raw_state_root: String,
    miner: String,
    treasury: String,
    tx_count: Option<u32>,
}

fn verify(parent: &Tip, input: &Candidate, now: u64) -> Result<Tip> {
    let h = &input.header;
    let height = parent.height.checked_add(1).ok_or("Height overflow")?;
    if h.number != format!("0x{height:x}") || h.parent_hash != parent.hash {
        return Err("Height or parent mismatch".into());
    }
    if input.timestamp_ms > now.saturating_add(90_000) {
        return Err("Block time exceeds the 90 second clock allowance".into());
    }
    let bits = lc::asert_next_bits_from_genesis(
        GENESIS_MS,
        INITIAL_BITS,
        parent.height.into(),
        parent.timestamp_ms,
        lc::ASERT_TARGET_SPACING_MS,
        lc::ASERT_HALF_LIFE_MS,
    )
    .map_err(consensus_error)?;
    if bits != h.pow_bits {
        return Err("Unexpected ASERT difficulty".into());
    }
    let peaks = parent
        .peaks
        .iter()
        .map(|p| bytes(p))
        .collect::<Result<Vec<_>>>()?;
    let mmr = lc::header_mmr_root_from_peaks(height.into(), &peaks);
    if mmr != bytes(&h.header_mmr_root)? || h.header_mmr_len != u64::from(height) {
        return Err("Header history commitment mismatch".into());
    }
    let state_root = bytes::<48>(&input.raw_state_root)?;
    let view = blake3::Hasher::new()
        .update(b"native-state-root-view")
        .update(&state_root)
        .finalize();
    if *view.as_bytes() != bytes(&h.state_root)? {
        return Err("The full state root is unavailable for this height".into());
    }
    // This header field tracks gross issued notes, including recycled fees.
    // These amounts reconstruct committed bytes. They do not validate issuance.
    let parse = |s: &str| {
        s.parse::<u64>()
            .map(u128::from)
            .map_err(|_| "Invalid reward amount")
    };
    let issued = parse(&input.miner)? + parse(&input.treasury)?;
    let supply = parent
        .supply
        .parse::<u128>()
        .ok()
        .and_then(|s| s.checked_add(issued))
        .ok_or("Supply field overflow")?;
    let mut header = lc::PowHeaderV2 {
        chain_id: bytes(&h.chain_id)?,
        rules_hash: bytes(&h.rules_hash)?,
        height: height.into(),
        timestamp_ms: input.timestamp_ms,
        parent_hash: bytes(&h.parent_hash)?,
        state_root,
        kernel_root: bytes(&h.kernel_root)?,
        nullifier_root: bytes(&h.nullifier_root)?,
        proof_commitment: [0; 48],
        da_root: bytes(&h.da_root)?,
        action_root: bytes(&h.extrinsics_root)?,
        tx_statements_commitment: [0; 48],
        version_commitment: lc::bitcoin80_mining_version_payload(h.mining_version),
        fee_commitment: [0; 48],
        supply_digest: supply,
        tx_count: 0,
        message_root: bytes(&h.message_root)?,
        message_count: h.message_count,
        header_mmr_root: mmr,
        header_mmr_len: h.header_mmr_len,
        pow_bits: h.pow_bits,
        nonce: bytes(&h.nonce)?,
        cumulative_work: bytes(&h.cumulative_work)?,
    };
    let chain_id = CHAIN_ID;
    if header.chain_id != chain_id
        || header.rules_hash != lc::native_rules_hash(&chain_id, height.into())
    {
        return Err("Unexpected chain or rules hash".into());
    }
    let claimed_hash = bytes::<32>(&input.hash)?;
    // chain_getHeader omits tx_count. Try the common counts before fetching
    // chunk zero (up to 1 MiB). A match is only a preimage hint. The complete
    // verifier below still enforces the hash threshold and cumulative work.
    header.tx_count = match input.tx_count {
        Some(n) if n <= MAX_ACTIONS => n,
        Some(_) => return Err("Action count exceeds the block limit".into()),
        None => (0..=32)
            .find(|&n| {
                header.tx_count = n;
                header.pow_hash() == claimed_hash
            })
            .ok_or("NeedActionCount")?,
    };
    let checkpoint = lc::TrustedCheckpointV2 {
        chain_id,
        rules_hash: lc::native_rules_hash(&chain_id, parent.height.into()),
        height: parent.height.into(),
        header_hash: bytes(&parent.hash)?,
        timestamp_ms: parent.timestamp_ms,
        pow_bits: parent.pow_bits,
        cumulative_work: bytes(&parent.work)?,
        header_mmr_root: bytes(&parent.mmr_root)?,
        header_mmr_len: parent.height.into(),
    };
    let hash = lc::verify_pow_header_v2_with_expected_bits(&checkpoint, &header, bits)
        .map_err(consensus_error)?;
    if hash != claimed_hash {
        return Err("Reconstructed proof of work does not match the block hash".into());
    }
    let next = lc::header_mmr_append_peaks(height.into(), &peaks, hash).map_err(consensus_error)?;
    Ok(Tip {
        height,
        hash: hex0x(hash),
        timestamp_ms: header.timestamp_ms,
        pow_bits: bits,
        work: hex0x(header.cumulative_work),
        supply: supply.to_string(),
        action_root: Some(hex0x(header.action_root)),
        parent_hash: Some(parent.hash.clone()),
        mmr_root: hex0x(mmr),
        tx_count: header.tx_count,
        peaks: next.iter().map(hex0x).collect(),
    })
}

// JSON metadata is separate from binary blocks so a large action body is
// neither hex-expanded nor deserialized into an unbounded collection.
pub fn dispatch(metadata: &[u8], body: &[u8]) -> Result<Value> {
    let mut request: Value = serde_json::from_slice(metadata).map_err(|_| "Bad request")?;
    match request["op"].as_str() {
        Some("genesis") => Ok(json!({
            "tip": genesis(), "chainId": hex0x(CHAIN_ID),
            "rulesHash": hex0x(lc::native_rules_hash(&CHAIN_ID, 0))
        })),
        Some("step") => {
            let parent = serde_json::from_value(request["parent"].take())
                .map_err(|_| "Invalid local tip")?;
            let candidate = serde_json::from_value(request["input"].take())
                .map_err(|_| "Invalid header fields")?;
            let now = request["now"].as_u64().ok_or("Invalid time")?;
            verify(&parent, &candidate, now).map(|tip| json!(tip))
        }
        #[cfg(not(feature = "native-vectors"))]
        Some("checkpoint") => {
            checkpoint::verify(body, request["now"].as_u64().ok_or("Invalid time")?)
                .map(|tip| json!(tip))
        }
        #[cfg(all(feature = "validity-lab", not(feature = "native-vectors")))]
        Some("labJournal" | "labVerify") => validity::check(&request, body),
        Some("inclusion") => actions::check(&request, body),
        _ => Err("Unknown verification request".into()),
    }
}

#[cfg(test)]
mod tests;

#[cfg(all(feature = "validity-lab", not(feature = "native-vectors")))]
mod validity;

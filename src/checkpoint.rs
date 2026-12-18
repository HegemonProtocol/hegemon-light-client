//! Verify the SMZL mainnet fold guest and open its authenticated restart state.
//! The publisher supplies no verification keys, image IDs or local trust roots.
use super::{
    bytes, hex0x, lc, Result, Tip, CHAIN_ID, GENESIS, GENESIS_MS, INITIAL_BITS, MAX_ACTIONS,
};
use bincode::Options;
use codec::{DecodeAll, Encode};
use risc0_zkvm::{sha::Digest, InnerReceipt, Receipt};

// Hegemon mainnet relay, HGFOLD01. Changing this is a consensus upgrade.
const IMAGE: &str = "0x3c78af00902aa8799315a8c0ffa481aa22bc2071b2ada9ba0af2ed6730f5d9e2";
const HEADER_LEN: usize = 724;
const MAX_RECEIPT: usize = 512 * 1024;
const MAX_STATE: usize = 1536;

#[derive(codec::Decode, Encode)]
struct State {
    head: lc::TrustedCheckpointV2,
    peaks: Vec<[u8; 32]>,
    anchor: Option<(u64, u64, u32)>,
    times: [u64; 10],
}

fn digest(encoded: &[u8]) -> [u8; 32] {
    *blake3::Hasher::new()
        .update(b"hegemon.asert-nipopows.restart-state.v1")
        .update(encoded)
        .finalize()
        .as_bytes()
}

fn start() -> Result<State> {
    let mut times = [0; 10];
    times[0] = GENESIS_MS;
    let genesis = bytes(GENESIS)?;
    Ok(State {
        head: lc::TrustedCheckpointV2 {
            chain_id: CHAIN_ID,
            rules_hash: lc::native_rules_hash(&CHAIN_ID, 0),
            height: 0,
            header_hash: genesis,
            timestamp_ms: GENESIS_MS,
            pow_bits: INITIAL_BITS,
            cumulative_work: lc::zero_work(),
            header_mmr_root: lc::empty_header_mmr_root(),
            header_mmr_len: 0,
        },
        peaks: vec![genesis],
        anchor: None,
        times,
    })
}

pub(super) fn verify(body: &[u8], now: u64) -> Result<Tip> {
    let frame = body
        .strip_prefix(b"HGCP0001")
        .ok_or("Unknown checkpoint format")?;
    let (length, data) = frame.split_at_checked(4).ok_or("Missing receipt length")?;
    let n = u32::from_le_bytes(length.try_into().unwrap()) as usize;
    if !(12..=MAX_RECEIPT).contains(&n)
        || !(n + HEADER_LEN + 1..=n + HEADER_LEN + MAX_STATE).contains(&data.len())
    {
        return Err("Invalid checkpoint size".into());
    }
    let (raw, rest) = data.split_at(n);
    let (state_bytes, header_bytes) = rest.split_at(rest.len() - HEADER_LEN);
    // Fixed-width bincode v1, InnerReceipt::Succinct. Bound the seal vector
    // before deserializing. Composite, Groth16 and dev receipts are prohibited.
    if raw[..4] != 1u32.to_le_bytes()
        || u64::from_le_bytes(raw[4..12].try_into().unwrap()) > ((n - 12) / 4) as u64
    {
        return Err("Expected a succinct STARK receipt".into());
    }
    let receipt: Receipt = bincode::DefaultOptions::new()
        .with_fixint_encoding()
        .with_limit(n as u64)
        .reject_trailing_bytes()
        .deserialize(raw)
        .map_err(|_| "Malformed STARK receipt")?;
    if !matches!(receipt.inner, InnerReceipt::Succinct(_)) {
        return Err("Expected a succinct STARK receipt".into());
    }
    let journal = &receipt.journal.bytes;
    let image = bytes::<32>(IMAGE)?;
    let genesis = start()?;
    if journal.len() != 308
        || &journal[..8] != b"HGFOLD01"
        || journal[8..40] != image
        || journal[40..72] != digest(&genesis.encode())
        || journal[72..104] != digest(state_bytes)
    {
        return Err("STARK journal does not bind SMZL genesis and restart state".into());
    }
    receipt
        .verify(Digest::from_bytes(image))
        .map_err(|_| "Invalid STARK proof")?;
    let state = State::decode_all(&mut &*state_bytes).map_err(|_| "Invalid restart state")?;
    let header =
        lc::PowHeaderV2::decode_all(&mut &*header_bytes).map_err(|_| "Invalid tip header")?;
    let h = &state.head;
    let height = u32::try_from(h.height).map_err(|_| "Height overflow")?;
    if h.height == 0
        || h.chain_id != CHAIN_ID
        || h.rules_hash != lc::native_rules_hash(&CHAIN_ID, h.height)
        || h.header_mmr_len != h.height
        || state.peaks.len() != (h.height + 1).count_ones() as usize
        || state.anchor.is_some()
        || state.times != genesis.times
        || h.cumulative_work == lc::zero_work()
        || h.encode() != journal[104..]
        || state.encode() != state_bytes
        || header.checkpoint() != *h
        || header.tx_count > MAX_ACTIONS
    {
        return Err("Checkpoint does not match the proved tip".into());
    }
    if h.timestamp_ms > now.saturating_add(90_000) {
        return Err("Checkpoint time exceeds the 90 second clock allowance".into());
    }
    // The receipt binds the tip hash. Recomputing it above authenticates
    // supply and action fields omitted from TrustedCheckpointV2.
    Ok(Tip {
        height,
        hash: hex0x(h.header_hash),
        timestamp_ms: h.timestamp_ms,
        pow_bits: h.pow_bits,
        work: hex0x(h.cumulative_work),
        supply: header.supply_digest.to_string(),
        action_root: Some(hex0x(header.action_root)),
        parent_hash: Some(hex0x(header.parent_hash)),
        mmr_root: hex0x(h.header_mmr_root),
        tx_count: header.tx_count,
        peaks: state.peaks.iter().map(hex0x).collect(),
    })
}

#[cfg(test)]
#[test]
fn mainnet_genesis_digest() {
    assert_eq!(
        hex::encode(digest(&start().unwrap().encode())),
        "0168ccfcc0838c6ffb90495d36dab2b4e06e4e8d435b363f67d7cdebbf4b1acb"
    );
}

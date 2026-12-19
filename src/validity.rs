//! Offline experiment only. Never advance a checkpoint, balance or payment
//! cursor with this result. The harness supplies its own locally replayed tips.
use super::*;
use bincode::Options;
use risc0_zkvm::{sha::Digest, InnerReceipt, Receipt};

const IMAGE: &str = include_str!("../experiments/validity/image-id.txt");

fn journal(start: u32, count: u32, tips: &[Tip]) -> Result<Vec<u8>> {
    if !(1..=934).contains(&start) || !(1..=64).contains(&count) || start + count > 935 {
        return Err("Range outside the historical experiment".into());
    }
    let prefix = start.min(13);
    if tips.len() != (prefix + count) as usize {
        return Err("Incomplete history".into());
    }
    let mut digest = blake3::Hasher::new();
    digest.update(b"hegemon.smzl.partial-action-check.v1");
    let mut spends = 0u32;
    for (i, tip) in tips.iter().enumerate() {
        if tip.height != start - prefix + i as u32
            || (tip.height == 0 && tip.hash != GENESIS)
            || (i > 0 && tip.parent_hash.as_ref() != Some(&tips[i - 1].hash))
        {
            return Err("Disconnected history".into());
        }
        digest.update(&bytes::<32>(&tip.hash)?);
        if tip.height >= start {
            if !(1..=32).contains(&tip.tx_count) {
                return Err("Invalid action count".into());
            }
            spends += tip.tx_count - 1;
            digest.update(&bytes::<32>(
                tip.action_root.as_deref().ok_or("Missing action root")?,
            )?);
            digest.update(&tip.tx_count.to_le_bytes());
        }
    }
    let mut j = b"HGVALX01".to_vec();
    for field in [start, count, spends] {
        j.extend(field.to_le_bytes());
    }
    j.extend(digest.finalize().as_bytes());
    Ok(j)
}

pub(super) fn check(request: &Value, raw: &[u8]) -> Result<Value> {
    let (start, count, tips): (u32, u32, Vec<Tip>) =
        serde_json::from_value(request["range"].clone()).map_err(|_| "Bad lab input")?;
    let expected = journal(start, count, &tips)?;
    if request["op"] == "labJournal" {
        return Ok(json!(hex0x(expected)));
    }
    if !(12..=512 * 1024).contains(&raw.len())
        || raw[..4] != 1u32.to_le_bytes()
        || u64::from_le_bytes(raw[4..12].try_into().unwrap()) > ((raw.len() - 12) / 4) as u64
    {
        return Err("Expected bounded succinct STARK".into());
    }
    let receipt: Receipt = bincode::DefaultOptions::new()
        .with_fixint_encoding()
        .with_limit(raw.len() as u64)
        .reject_trailing_bytes()
        .deserialize(raw)
        .map_err(|_| "Malformed lab receipt")?;
    if !matches!(receipt.inner, InnerReceipt::Succinct(_)) || receipt.journal.bytes != expected {
        return Err("Receipt does not match this verified range".into());
    }
    let image = bytes::<32>(IMAGE.trim())?;
    receipt
        .verify(Digest::from_bytes(image))
        .map_err(|_| "Invalid lab proof")?;
    Ok(
        json!({"scope":"partial-action-check","first":start,"last":start+count-1,
        "spends":u32::from_le_bytes(expected[16..20].try_into().unwrap())}),
    )
}

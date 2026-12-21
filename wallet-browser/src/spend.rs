//! Ordinary HGN transfers via the same production path as the v0.12 private-spend CLI.
#[cfg(not(target_family = "wasm"))]
use super::session::Session;
use super::{Error, Result};
#[cfg(not(target_family = "wasm"))]
use serde_json::{json, Value};
#[cfg(not(target_family = "wasm"))]
use synthetic_crypto::private_note_payload::NoteState;
#[cfg(not(target_family = "wasm"))]
use wallet::{
    poseidon2_v8_sync::{
        encode_private_spend_candidate_action, project_private_spend_candidate_action,
    },
    private_spend_build::{
        self as build, OutputRequest, SpendInput, SpendOperation, SpendReference,
    },
    ShieldedAddress,
};

pub(super) fn atoms(s: &str) -> Result<u64> {
    let n = s.parse::<u64>().map_err(|_| "amount")?;
    if n.to_string() != s || n > 2_100_000_000_000_000 {
        return Err(Error("amount"));
    }
    Ok(n)
}

// The common circuit has exactly two slots. Prefer the smallest sufficient
// single note, then the smallest pair. No implicit multi-transaction sends.
pub(super) fn select(values: &[u64], needed: u64) -> Result<(usize, Option<usize>, u64)> {
    let mut order: Vec<_> = (0..values.len()).collect();
    order.sort_by_key(|&i| values[i]);
    if let Some(&i) = order.iter().find(|&&i| values[i] >= needed) {
        return Ok((i, None, values[i]));
    }
    let mut best = None;
    let mut right = order.len().saturating_sub(1);
    for left in 0..order.len() {
        while left < right {
            let (a, b) = (order[left], order[right]);
            let total = values[a].checked_add(values[b]).ok_or("amount")?;
            if total < needed {
                break;
            }
            if best.is_none_or(|(_, _, v)| total < v) {
                best = Some((a, Some(b), total));
            }
            right -= 1;
        }
    }
    best.ok_or(Error("fragmented"))
}

#[cfg(not(target_family = "wasm"))]
pub fn pay(s: &mut Session, recipient: &str, amount: &str, fee: &str) -> Result<Value> {
    s.complete()?;
    let (amount, fee) = (atoms(amount)?, atoms(fee)?);
    let needed = amount.checked_add(fee).ok_or("amount")?;
    if amount == 0 {
        return Err(Error("amount"));
    }
    let dest = ShieldedAddress::decode(recipient).map_err(|_| "address")?;
    if dest.encode()? != recipient {
        return Err(Error("address"));
    }
    let store = &s.store;
    let balance = store.private_spend_balance()?;
    if balance.ordinary_reserved.notes != 0
        || store
            .private_spend_attempts()?
            .iter()
            .any(|a| a.mined_in.is_none() && !a.inputs_consumed)
    {
        return Err(Error("pending"));
    }
    if balance.ordinary_available.atoms < u128::from(needed) {
        return Err(Error("funds"));
    }
    let tip = store.poseidon2_v8_tip()?;
    let context = s.authority.context();
    s.authority.authorize_current(tip.height + 1)?;
    store.require_launch_context(context)?;
    let reference = SpendReference {
        chain_id: context.chain_id(),
        parent_hash: tip.block_hash,
        parent_height: tip.height,
        merkle_root: tip.anchor,
    };
    let keys = store.derived_keys()?.ok_or("locked")?;
    let private = store.private_spend_notes()?;
    let owned = store.poseidon2_v8_owned_notes()?;
    let mut options = std::collections::BTreeMap::new();
    for n in &private {
        if n.spent {
            continue;
        }
        let opened = n.opening()?;
        if opened.note.asset_id == 0
            && opened.note.value > 0
            && matches!(opened.state, NoteState::Ordinary { .. })
        {
            options.insert(n.position, opened.note.value);
        }
    }
    for n in &owned {
        if !n.spent && n.opening.asset_id == 0 && n.opening.value > 0 {
            options.insert(n.position, n.opening.value);
        }
    }
    let (positions, values): (Vec<_>, Vec<_>) = options.into_iter().unzip();
    let (a, b, total) = select(&values, needed)?;
    let input = |i: usize| -> Result<SpendInput> {
        let pos = positions[i];
        if let Some(n) = private.iter().find(|n| n.position == pos) {
            let path = store
                .poseidon2_v8_canonical_note_witness_at(n.commitment, pos)?
                .ok_or("witness")?;
            if path.anchor != tip.anchor {
                return Err(Error("witness"));
            }
            return Ok(SpendInput::stored(n, &keys, path.path)?);
        }
        let n = owned.iter().find(|n| n.position == pos).ok_or("witness")?;
        if n.anchor != tip.anchor {
            return Err(Error("witness"));
        }
        Ok(SpendInput::from_owned_note(n, &keys, reference.chain_id)?)
    };
    // Change always goes to the registered address in the original backup.
    // This makes a full rescan recover change even after losing the journal.
    let prepared = build::prepare(
        reference,
        fee,
        [
            input(a)?,
            match b {
                Some(i) => input(i)?,
                None => SpendInput::dummy()?,
            },
        ],
        [
            OutputRequest {
                recipient: dest,
                value: amount,
            },
            OutputRequest {
                recipient: store.primary_address()?,
                value: total - needed,
            },
        ],
        SpendOperation::Ordinary,
    )?;
    let id = store.reserve_private_spend(context, &prepared)?;
    let retain = || -> Result<u64> {
        let started = std::time::Instant::now();
        #[cfg(not(all(feature = "testnet", target_family = "wasm")))]
        let carrier = prepared.prove_authorized(context)?;
        #[cfg(all(feature = "testnet", target_family = "wasm"))]
        let carrier = prepared.prove_local_candidate()?;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let action = encode_private_spend_candidate_action(context, &carrier)?;
        store.retain_private_spend_action(context, id, &action)?;
        Ok(elapsed_ms)
    };
    let Ok(proof_ms) = retain() else {
        store.cancel_private_spend_preparation(id)?;
        return Err(Error("proof"));
    };
    // Mark SubmissionUncertain before export. The browser worker must also
    // commit the sealed state to IndexedDB before releasing this reply.
    let action = store.private_spend_submission_bytes(context, id)?;
    let (expected, carrier) = project_private_spend_candidate_action(&action)?;
    #[cfg(not(all(feature = "testnet", target_family = "wasm")))]
    let request =
        wallet::private_spend_rpc::prepare_submit_request(context, tip.height + 1, &carrier)?;
    #[cfg(all(feature = "testnet", target_family = "wasm"))]
    let request = wallet::private_spend_rpc::prepare_submit_request_local_candidate(
        &s.authority,
        tip.height + 1,
        &carrier,
    )?;
    s.sent = Some((id, expected));
    Ok(
        json!({"id":format!("0x{}",hex::encode(expected)),"request":request,"attempt":hex::encode(id),
        "proofMs":proof_ms}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn amount_and_coin_selection() {
        for invalid in ["+12", "-1", "05", "", "3.5", "2100000000000001"] {
            assert!(atoms(invalid).is_err());
        }
        assert_eq!(select(&[12, 9, 3, 7], 8).unwrap(), (1, None, 9));
        assert_eq!(select(&[6, 4, 5, 3], 9).unwrap().2, 9);
        assert_eq!(select(&[5, 5], 10).unwrap(), (0, Some(1), 10));
        assert!(select(&[3, 3, 3], 8).is_err());
        assert!(select(&[], 1).is_err());
    }
}

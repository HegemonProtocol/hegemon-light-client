//! Ordinary HGN transfers via the same production path as the v0.12 private-spend CLI.
use super::{session::Session, Error, Result};
use serde_json::{json, Value};
use synthetic_crypto::private_note_payload::NoteState;
use wallet::{
    poseidon2_v8_sync::{
        encode_private_spend_candidate_action, project_private_spend_candidate_action,
    },
    private_spend_build::{
        self as build, OutputRequest, SpendInput, SpendOperation, SpendReference,
    },
    private_spend_rpc::prepare_submit_request,
    ShieldedAddress,
};

use crate::amounts::{atoms, select};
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
        let carrier = prepared.prove_authorized(context)?;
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
    let request = prepare_submit_request(context, tip.height + 1, &carrier)?;
    s.sent = Some((id, expected));
    Ok(
        json!({"id":format!("0x{}",hex::encode(expected)),"request":request,"attempt":hex::encode(id),
        "proofMs":proof_ms}),
    )
}

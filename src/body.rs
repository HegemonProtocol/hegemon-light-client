//! Shared by the browser verifier and the native wallet scanner.
use codec::{Compact, Decode};
use hegemon_hash384::{blake2b_384_domain_hash, domains};

use std::collections::BTreeSet;

fn length(cursor: &mut &[u8]) -> Result<usize, String> {
    Compact::<u32>::decode(cursor)
        .map(|n| n.0 as usize)
        .map_err(|_| "Invalid SCALE compact length".into())
}

pub fn checked_actions(
    root: [u8; 32],
    expected: u32,
    digest: [u8; 48],
    body: &[u8],
) -> Result<Vec<&[u8]>, String> {
    if blake2b_384_domain_hash(domains::NATIVE_ACTION_BODY_V3, [body]) != digest {
        return Err("Action body digest mismatch".into());
    }
    let mut cursor = body;
    let count = length(&mut cursor)?;
    if count > 10_000 || count != expected as usize {
        return Err("Action count mismatch".into());
    }
    let mut ids = Vec::with_capacity(count);
    let mut actions = Vec::with_capacity(count);
    let mut seen = BTreeSet::new();
    let mut total = 0usize;
    for _ in 0..count {
        let n = length(&mut cursor)?;
        if !(49..=2 * 1024 * 1024 + 16 * 1024).contains(&n) || n > cursor.len() {
            return Err("Invalid action length".into());
        }
        total += n;
        if total > 64 * 1024 * 1024 {
            return Err("Block exceeds action byte limit".into());
        }
        let (action, rest) = cursor.split_at(n);
        cursor = rest;
        // The active PendingAction SCALE layout is exactly the 48-byte ID
        // followed by PendingActionIdentityBodyV3. No inner execution here.
        let id = blake2b_384_domain_hash(domains::ACTION_ID_V3, [&action[48..]]);
        if id != action[..48] || !seen.insert(id) {
            return Err("Invalid or repeated action ID".into());
        }
        ids.push(id);
        actions.push(action);
    }
    if !cursor.is_empty() || protocol_kernel::compute_native_action_root_v1(&ids) != root {
        return Err("Body does not match the verified action root".into());
    }
    Ok(actions)
}

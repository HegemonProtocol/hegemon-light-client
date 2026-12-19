use super::{body::checked_actions, bytes, Result};
use serde_json::{json, Value};

pub(super) fn check(request: &Value, body: &[u8]) -> Result<Value> {
    let root: [u8; 32] = bytes(request["root"].as_str().ok_or("Missing action root")?)?;
    let target: [u8; 48] = bytes(request["id"].as_str().ok_or("Missing action ID")?)?;
    let digest = bytes::<48>(request["digest"].as_str().ok_or("Missing body hash")?)?;
    let count = request["count"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or("Action count mismatch")?;
    let actions = checked_actions(root, count, digest, body)?;
    Ok(json!({"index": actions.iter().position(|action| action[..48] == target)}))
}

// Public disposable test vectors only. Pipe directly into the loopback benchmark.
use base64::{engine::general_purpose::STANDARD, Engine};
use codec::Encode;
use serde_json::json;
use wallet::RootSecret;
fn main() {
    let rows: Vec<_> = (1..=96u8).map(|i| {
        let keys = RootSecret::from_bytes([i;32]).derive();
        let primary = keys.poseidon2_v8_address(0).unwrap();
        json!({
            "key":STANDARD.encode(primary.secret_key().to_bytes()),
            "recipient":format!("0x{}",hex::encode(keys.poseidon2_v8_recipient_words(0).unwrap().encode()))
        })
    }).collect();
    println!("{}", json!(rows));
}

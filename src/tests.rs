use super::*;
use codec::Encode;
use hegemon_hash384::{blake2b_384_domain_hash as digest, domains};

#[test]
fn pins_do_not_drift() {
    let network = dispatch(br#"{"op":"genesis"}"#, &[]).unwrap();
    assert_eq!(network["tip"]["height"], 0);
    assert_eq!(network["tip"]["work"], hex0x([0; 48]));
    assert_eq!(
        lc::asert_next_bits_from_genesis(
            GENESIS_MS,
            INITIAL_BITS,
            0,
            GENESIS_MS,
            lc::ASERT_TARGET_SPACING_MS,
            lc::ASERT_HALF_LIFE_MS
        )
        .unwrap(),
        INITIAL_BITS
    );
    assert_eq!(
        lc::native_rules_hash(&CHAIN_ID, 1),
        lc::MAINNET_LAUNCH_RULES_HASH
    );
    #[cfg(not(feature = "native-vectors"))]
    {
        assert_eq!(
            network["chainId"],
            "0x6ff3d5d269d67175f7572bda1ee0e12bd3c3e2859f6a57a8f6688e52f9a8f11c"
        );
        assert_eq!(
            network["tip"]["hash"],
            "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3"
        );
        assert_eq!(network["tip"]["timestampMs"], 1797606000000u64);
        assert_eq!(network["tip"]["powBits"], 419631887);
    }
}

#[test]
fn rejects_reordering_duplicates_and_forged_ids_even_with_fresh_body_digest() {
    let make = |data: &[u8]| {
        let id = digest(domains::ACTION_ID_V3, [data]);
        (id, [id.as_slice(), data].concat())
    };
    let (a, one) = make(b"first bytes");
    let (b, two) = make(b"more bytes");
    let check = |body: &[u8], ids: &[[u8; 48]]| {
        let meta = json!({
            "op":"inclusion", "id":hex0x(a), "count":ids.len(),
            "root":hex0x(protocol_kernel::compute_native_action_root_v1(ids)),
            "digest":hex0x(digest(domains::NATIVE_ACTION_BODY_V3,[body])),
        });
        dispatch(&serde_json::to_vec(&meta).unwrap(), body)
    };
    let mut body = vec![one.clone(), two.clone()].encode();
    assert_eq!(check(&body, &[a, b]).unwrap()["index"], 0);
    assert!(check(&body, &[b, a]).is_err());
    assert!(check(&vec![one.clone(), one].encode(), &[a, a]).is_err());
    body[3] ^= 1;
    assert!(check(&body, &[a, b]).is_err());
    body[3] ^= 1;
    body.push(1);
    assert!(check(&body, &[a, b]).is_err());
    assert!(check(&[0xff], &[]).is_err());
}

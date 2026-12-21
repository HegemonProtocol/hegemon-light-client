//! Offline synthetic notes on a disposable wallet mirror. Nothing is broadcast.
//! These artificial block hashes are confined to this unit test, never accepted
//! by the packaged PoW verifier or a live network.
use super::session::{handle, hex_bytes, Request, Session, GENESIS};
use base64::{engine::general_purpose::STANDARD, Engine};
use codec::{DecodeAll, Encode};
use hegemon_hash384::{blake2b_384_domain_hash as digest, domains};
use rand::{rngs::StdRng, SeedableRng};
use serde_json::{json, Value};
use std::path::Path;
use transaction_core::hashing_pq::ciphertext_hash_bytes;
use wallet::{
    notes::NoteCiphertext, poseidon2_v8_coinbase::build_poseidon2_v8_rewards_args,
    poseidon2_v8_sync::encode_private_spend_candidate_action, private_spend_rpc as rpc,
    Poseidon2V8CanonicalBlock, RootSecret, ShieldedAddress, WalletStore,
};

fn address(key: u8) -> ShieldedAddress {
    RootSecret::from_bytes([key; 32])
        .derive()
        .poseidon2_v8_address(0)
        .unwrap()
        .shielded_address()
}
fn reward() -> Vec<u8> {
    let dst = address(42);
    let args =
        build_poseidon2_v8_rewards_args(&dst, 400_000_000, &dst, 0, &mut StdRng::seed_from_u64(97))
            .unwrap();
    let ciphertext = NoteCiphertext::from_chain_bytes(&args.miner_note.encrypted_note.encode())
        .unwrap()
        .to_da_bytes()
        .unwrap();
    let version = protocol_versioning::launch_candidate::RP06_VERSION_BINDING;
    let body = (
        (version.circuit, version.crypto),
        1u16,
        12u16,
        [0u8; 48],
        Vec::<u8>::new(),
        Vec::<u8>::new(),
        vec![ciphertext_hash_bytes(&ciphertext)],
        vec![ciphertext.len() as u32],
        args.encode(),
        0u64,
        None::<u8>,
    )
        .encode();
    [
        digest(domains::ACTION_ID_V3, [body.as_slice()]).as_slice(),
        &body,
    ]
    .concat()
}
fn hash(h: u64) -> String {
    if h == 0 {
        GENESIS.into()
    } else {
        format!("0x{h:064x}")
    }
}
fn open(dir: &Path, h: u64) -> Option<Session> {
    let id: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/wallet-identity.json")).unwrap();
    let req = Request::Open {
        backup: STANDARD.encode(include_bytes!("../../tests/fixtures/wallet-v20.bin")),
        password: b"disposable test passphrase".to_vec(),
        address: address(42).encode().unwrap(),
        config: id["config"].clone(),
        parameters: id["parameters"].clone(),
        genesis: GENESIS.into(),
        height: h,
        hash: hash(h),
    };
    let mut s = None;
    handle(dir, &mut s, req).unwrap();
    s
}
fn fixture(h: u64, actions: Vec<Vec<u8>>) -> Value {
    let body = actions.encode();
    let ids = actions
        .iter()
        .map(|a| a[..48].try_into().unwrap())
        .collect::<Vec<_>>();
    let root = protocol_kernel::compute_native_action_root_v1(&ids);
    let digest = digest(domains::NATIVE_ACTION_BODY_V3, [body.as_slice()]);
    json!({"op":"chunk","index":0,"data":format!("0x{}",hex::encode(&body)),
        "header":{"height":h,"hash":hash(h),"parent":hash(h-1),"count":ids.len(),"size":body.len(),
        "root":format!("0x{}",hex::encode(root)),"digest":format!("0x{}",hex::encode(digest))}})
}
fn block(h: u64, actions: Vec<Vec<u8>>) -> Request {
    serde_json::from_value(fixture(h, actions)).unwrap()
}

// Invoked only by the offline Chromium benchmark. Create the encrypted
// reward, or independently validate the browser proof and its change.
#[test]
#[ignore]
fn browser_fixture() {
    let out = std::path::PathBuf::from(std::env::var_os("HGN_TEST_DIR").unwrap());
    let network = std::env::var("HGN_TEST_NETWORK").unwrap();
    assert!(matches!(network.as_str(), "mainnet" | "testnet"));
    let testnet = network == "testnet";
    let mut dev: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/testnet-first.json")).unwrap();
    let manifest = include_bytes!("../../wallet-browser/testnet.json");
    dev["config"]["networkManifest"] = serde_json::from_slice(manifest).unwrap();
    let genesis = hex_bytes(dev["gh"].as_str().unwrap()).unwrap();
    let token = rpc::DevelopmentPrivateSpendAuthority::from_verified_node(
        manifest,
        genesis,
        genesis,
        &dev["config"],
        &dev["parameters"],
        121,
    )
    .unwrap();
    let carrier = out.join("public-carrier.bin");
    let mut blocks: Vec<_> = (1..=121)
        .map(|h| fixture(h, if h == 1 { vec![reward()] } else { vec![] }))
        .collect();
    if testnet {
        blocks[0]["header"]["parent"] = dev["gh"].clone();
    }
    let mut receipt = None;
    if carrier.exists() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let mut state = open(dir, 122);
        let main = state.as_ref().unwrap().authority.context();
        let bytes = std::fs::read(carrier).unwrap();
        // Check the real browser carrier against both upstream authorization
        // paths independently of the WASM dispatch code.
        assert_eq!(
            rpc::prepare_submit_request(main, 122, &bytes).is_ok(),
            !testnet
        );
        assert_eq!(
            rpc::prepare_submit_request_local_candidate(&token, 122, &bytes).is_ok(),
            testnet
        );
        assert!(rpc::prepare_submit_request(token.context(), 122, &bytes).is_err());
        let context = if testnet { token.context() } else { main };
        let action = encode_private_spend_candidate_action(context, &bytes).unwrap();
        receipt = Some(format!("0x{}", hex::encode(&action[..48])));
        blocks.push(fixture(122, vec![action]));
        if testnet {
            let path = dir.join("testnet.db");
            std::fs::write(&path, include_bytes!("../../tests/fixtures/wallet-v20.bin")).unwrap();
            let store = WalletStore::open(path, "disposable test passphrase").unwrap();
            store
                .initialize_private_spend_development_context(&token)
                .unwrap();
            for row in &blocks {
                let header = &row["header"];
                let body = hex::decode(&row["data"].as_str().unwrap()[2..]).unwrap();
                let block = Poseidon2V8CanonicalBlock {
                    height: header["height"].as_u64().unwrap(),
                    hash: hex_bytes(header["hash"].as_str().unwrap()).unwrap(),
                    parent_hash: hex_bytes(header["parent"].as_str().unwrap()).unwrap(),
                    action_bytes: Vec::<Vec<u8>>::decode_all(&mut body.as_slice()).unwrap(),
                };
                store
                    .apply_private_spend_development_block(&block, &token)
                    .unwrap();
            }
            assert_eq!(
                store
                    .private_spend_balance()
                    .unwrap()
                    .ordinary_available
                    .atoms,
                299_995_000
            );
        } else {
            for row in &blocks {
                handle(
                    dir,
                    &mut state,
                    serde_json::from_value(row.clone()).unwrap(),
                )
                .unwrap();
            }
            let after = handle(dir, &mut state, Request::Balance).unwrap();
            assert_eq!(after["available"], "299995000");
        }
    }
    let data = json!({"blocks":blocks,"recipient":address(53).encode().unwrap(),"receipt":receipt});
    std::fs::write(out.join("inputs.json"), serde_json::to_vec(&data).unwrap()).unwrap();
}

#[test]
fn offline_spend_and_change() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let mut s = open(dir, 1);
    assert_eq!(
        handle(dir, &mut s, Request::Balance).unwrap_err().0,
        "incomplete"
    );
    let mut invalid = block(1, vec![reward()]);
    if let Request::Chunk { ref mut data, .. } = invalid {
        data.replace_range(2..4, "ff");
    }
    assert!(handle(dir, &mut s, invalid).is_err());
    assert!(handle(dir, &mut s, Request::Balance).is_err());
    handle(dir, &mut s, block(1, vec![reward()])).unwrap();
    let first = handle(dir, &mut s, Request::Balance).unwrap();
    assert_eq!(first["immature"], "400000000");
    assert_eq!(first["available"], "0");
    drop(s);
    let mut s = open(dir, 121);
    for h in 2..=121 {
        handle(dir, &mut s, block(h, vec![])).unwrap();
    }
    assert_eq!(
        handle(dir, &mut s, Request::Balance).unwrap()["available"],
        "400000000"
    );
    let payment = || Request::Pay {
        recipient: address(53).encode().unwrap(),
        amount: "100000000".into(),
        fee: "5000".into(),
    };
    let started = std::time::Instant::now();
    let public = handle(dir, &mut s, payment()).unwrap();
    println!(
        "Native proof {} ms, payment {} ms",
        public["proofMs"],
        started.elapsed().as_millis()
    );
    let pending = handle(dir, &mut s, Request::Balance).unwrap();
    assert_eq!(pending["uncertain"], 1);
    assert_eq!(pending["attempt"], public["attempt"]);
    assert_eq!(public["request"]["binding_circuit"], 12);
    assert_eq!(public["request"]["binding_crypto"], 7);
    assert!(handle(dir, &mut s, payment()).is_err());
    let bytes = STANDARD
        .decode(public["request"]["public_args"].as_str().unwrap())
        .unwrap();
    let action =
        encode_private_spend_candidate_action(s.as_ref().unwrap().authority.context(), &bytes)
            .unwrap();
    assert_eq!(&bytes[..8], b"HGPSLC02");
    assert_eq!(&bytes[5784..5788], b"SMZL");
    assert_eq!(public["id"], format!("0x{}", hex::encode(&action[..48])));
    assert!(handle(
        dir,
        &mut s,
        Request::Ack {
            hash: format!("0x{:096x}", 1)
        }
    )
    .is_err());
    let reserved = handle(
        dir,
        &mut s,
        Request::Ack {
            hash: public["id"].as_str().unwrap().into(),
        },
    )
    .unwrap();
    assert_eq!(reserved["reserved"], "400000000");
    assert_eq!(reserved["uncertain"], 0);
    drop(s);
    let mut s = open(dir, 122);
    handle(dir, &mut s, block(122, vec![action])).unwrap();
    let after = handle(dir, &mut s, Request::Balance).unwrap();
    assert_eq!(after["available"], "299995000");
    assert_eq!(after["included"], 1);
    handle(dir, &mut s, Request::Rewind).unwrap();
    drop(s);
    let mut s = open(dir, 121);
    let reverted = handle(dir, &mut s, Request::Balance).unwrap();
    assert_eq!(reverted["available"], "0");
    assert_eq!(reverted["pending"], 1);
}

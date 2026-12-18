// Test-only fixture generator for a disposable upstream v0.12.0 source tree.
// See tests/README.md. This runs inside native::mainnet_launch_tests.
#[test]
fn export_light_client_vectors() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    cfg.miner_address = Some(
        include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/testdata/mainnet-launch-rehearsal/miner.public"
        ))
        .to_owned(),
    );
    let node = NativeNode::open(cfg).unwrap();
    let rpc = |name, args| dispatch_rpc_method(&node, name, args).unwrap();
    let mut rows = Vec::new();
    for height in 0..=3 {
        if height > 0 {
            let work = node.prepare_work().unwrap();
            let seal = mine_native_rounds(work.clone(), 0, 2048).seal.unwrap();
            node.import_mined_block(&work, seal).unwrap().unwrap();
        }
        let hash = rpc("chain_getBlockHash", json!([height]));
        rows.push(json!({
            "latest": rpc("hegemon_latestBlock", json!([])),
            "header": rpc("chain_getHeader", json!([hash])),
            "reward": rpc("hegemon_blockReward", json!([hash])),
            "chunk": if height == 0 { Value::Null } else { rpc("chain_getBlockActionsChunk", json!([hash, 0])) },
            "timestamp": rpc("hegemon_blockTimestamps", json!([height, height])),
        }));
    }
    fs::write(
        std::env::var("HGN_VECTOR_PATH").unwrap(),
        serde_json::to_vec_pretty(&rows).unwrap(),
    )
    .unwrap();
}

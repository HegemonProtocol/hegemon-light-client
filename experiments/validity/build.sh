#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/../.."
cargo build --locked -j 3 --release --lib --target wasm32-unknown-unknown --features validity-lab
# Keep a dedicated copy even if the next normal build overwrites Cargo's output.
cp target/wasm32-unknown-unknown/release/hegemon_light_client.wasm target/validity-lab.wasm

//! The narrow, fresh-wallet subset of Hegemon v0.12 wallet/src/store.rs.
//! No general bincode decoder for wallet history or migrations. A restored
//! file must match the complete state that the native wallet would create.

use argon2::{Argon2, Block};
use chacha20poly1305::{AeadInPlace, ChaCha20Poly1305, KeyInit};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use transaction_core::hashing_pq::{felts_to_bytes48, prf_key, spend_auth_key_bytes};
use zeroize::Zeroizing;

use super::{keys::Keys, Error, FILE_SIZE};

const VERSION: u32 = 20;
const STATE_SIZE: usize = 876;
const TAG_SIZE: usize = 16;
const ROOT_OFFSET: usize = 4 + 4 + 1 + 8; // mode, tree depth, Some, byte length

#[derive(Serialize, Deserialize)]
struct WalletFile<'a> {
    version: u32,
    salt: &'a [u8],
    nonce: &'a [u8],
    ciphertext: &'a [u8],
}

// Bincode v1 uses the same encoding for empty collections of any type.
// Do not permit custom values or import a populated native database.
type Empty = Vec<()>;
type Absent = Option<()>;

#[derive(Serialize, Default)]
struct EmptyV8 {
    genesis_hash: Absent,
    tree_levels: Empty,
    root_log: Empty,
    stablecoin_root: Absent,
    owned_notes: Empty,
    nullifiers: Empty,
    blocks: Empty,
    pending_rewards: Empty,
    maturity_blocks: u64,
}

#[derive(Serialize, Default)]
struct History {
    notes: Empty,
    pending: Empty,
    recent: Empty,
    commitments: Empty,
    commitment_sources: Empty,
    next_commitment_index: u64,
    next_ciphertext_index: u64,
    last_synced_height: u64,
    last_synced_block_hash: Absent,
    outgoing_disclosures: Empty,
    genesis_hash: Absent,
    multisig_accounts: Empty,
    local_note_openings: Empty,
    poseidon2_v8: EmptyV8,
    reservations: Empty,
    htlc_swaps: Empty,
    treasuries: Empty,
    native_launch_context: Absent,
    native_rp06_transfers: Empty,
    private_spend_issued: (u32, Empty),
    private_spend_notes: Empty,
    private_spend_templates: Empty,
    private_spend_attempts: Empty,
    private_spend_relation_digest: Absent,
    asset_spend: (Absent, Absent, Empty, Empty, Empty),
    recovery: (Empty, Empty),
}

fn state(
    root: &[u8; 32],
    keys: &Keys,
    next_address_index: u32,
) -> Result<Zeroizing<Vec<u8>>, Error> {
    let spend = keys.spend.as_slice();
    let view = keys.view.as_slice();
    let enc = keys.encryption.as_slice();
    let div = keys.diversifier.as_slice();
    let incoming = (view, enc, div);
    // The serialized full viewing key uses the historical auth value.
    // The v5 address derives its V8 authorization separately.
    let mut nullifier = Zeroizing::new([0u8; 32]);
    let prf = Zeroizing::new(felts_to_bytes48(&[prf_key(spend); 6]));
    nullifier[..8].copy_from_slice(&prf[..8]);
    let auth = spend_auth_key_bytes(spend);
    let fresh = (
        0u32,  // WalletMode::Full
        32u32, // tree depth
        Some(root.as_slice()),
        Some((spend, view, enc, div)),
        incoming,
        Some((incoming, nullifier.as_slice(), auth.as_slice())),
        Some((view, div)),
        next_address_index,
        History {
            private_spend_issued: (1, vec![]),
            ..History::default()
        },
    );
    let mut bytes = Zeroizing::new(Vec::with_capacity(STATE_SIZE + TAG_SIZE));
    bincode::serialize_into(&mut *bytes, &fresh).map_err(|_| Error::Internal)?;
    if bytes.len() != STATE_SIZE {
        return Err(Error::Internal);
    }
    Ok(bytes)
}

fn cipher(password: &[u8], salt: &[u8]) -> Result<ChaCha20Poly1305, Error> {
    // Match the native Argon2id v19 settings. Wipe the scratch space as well.
    let argon = Argon2::default();
    let mut memory = Zeroizing::new(vec![Block::new(); argon.params().block_count()]);
    let mut key = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into_with_memory(password, salt, &mut *key, &mut *memory)
        .map_err(|_| Error::Internal)?;
    Ok(ChaCha20Poly1305::new((&*key).into()))
}

pub fn create(password: &[u8], random: &[u8; 60]) -> Result<(Vec<u8>, String), Error> {
    let root: &[u8; 32] = random[..32].try_into().unwrap();
    let salt = &random[32..48];
    let nonce = &random[48..];
    if root == &[0; 32] {
        return Err(Error::Internal);
    }
    let keys = Keys::derive(root);
    let mut bytes = state(root, &keys, 1)?;
    cipher(password, salt)?
        .encrypt_in_place(nonce.into(), salt, &mut *bytes)
        .map_err(|_| Error::Internal)?;
    let file = WalletFile {
        version: VERSION,
        salt,
        nonce,
        ciphertext: &bytes,
    };
    let backup = bincode::serialize(&file).map_err(|_| Error::Internal)?;
    Ok((backup, keys.address()?))
}

pub fn open(password: &[u8], backup: &[u8]) -> Result<String, Error> {
    if backup.len() != FILE_SIZE {
        return Err(Error::Format);
    }
    // Borrowed slices only. Reject invalid lengths before invoking the KDF.
    let file: WalletFile = bincode::deserialize(backup).map_err(|_| Error::Format)?;
    if file.version != VERSION
        || file.salt.len() != 16
        || file.nonce.len() != 12
        || file.ciphertext.len() != STATE_SIZE + TAG_SIZE
    {
        return Err(Error::Format);
    }
    let mut bytes = Zeroizing::new(file.ciphertext.to_vec());
    cipher(password, file.salt)?
        .decrypt_in_place(file.nonce.into(), file.salt, &mut *bytes)
        .map_err(|_| Error::Authentication)?;
    let root: &[u8; 32] = bytes[ROOT_OFFSET..ROOT_OFFSET + 32].try_into().unwrap();
    let keys = Keys::derive(root);
    // walletd reads the primary address without advancing the counter.
    // bootstrap-new and Chromium issue it explicitly. Both register address
    // zero for scanning and must match the entire empty state.
    let fresh = bytes.ct_eq(&state(root, &keys, 0)?);
    let issued = bytes.ct_eq(&state(root, &keys, 1)?);
    if !bool::from(fresh | issued) {
        return Err(Error::Format);
    }
    keys.address()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_authenticated_backup_with_another_index() {
        let password = b"disposable test passphrase";
        let root = [42; 32];
        let salt = [7u8; 16];
        let nonce = [8u8; 12];
        let mut bytes = state(&root, &Keys::derive(&root), 2).unwrap();
        cipher(password, &salt)
            .unwrap()
            .encrypt_in_place((&nonce).into(), &salt, &mut *bytes)
            .unwrap();
        let backup = bincode::serialize(&WalletFile {
            version: VERSION,
            salt: &salt,
            nonce: &nonce,
            ciphertext: &bytes,
        })
        .unwrap();
        assert_eq!(backup.len(), FILE_SIZE);
        assert_eq!(open(password, &backup), Err(Error::Format));
    }
}

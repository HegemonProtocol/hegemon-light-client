//! Address zero only. Adapted from Hegemon 539c6c30, wallet/src/{keys,address}.rs
//! and circuits/transaction/src/smallwood_poseidon2_v8_coinbase.rs (MIT, Pauli Group).
//! Keep the native field conversions here because the full circuit crate also
//! brings in the host prover. The underlying primitives are the upstream crates.

use bech32::{ToBase32, Variant};
use hegemon_field::GOLDILOCKS_MODULUS;
use hegemon_hash384::{blake2b_384_domain_hash, domains};
use protocol_versioning::CRYPTO_SUITE_ETA;
use sha2::{Digest, Sha256, Sha512};
use synthetic_crypto::{deterministic::expand_to_length, ml_kem::MlKemKeyPair, traits::KemKeyPair};
use transaction_core::poseidon2_width16::{poseidon2_width16_sponge, Felt};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use super::Error;

const ADDRESS_INDEX: u32 = 0;
const SINGLE_KEY_DOMAIN: u64 = 0x4853_4b41_5632_0001;
const RECIPIENT_DOMAIN: &[u8] = b"hegemon.wallet.poseidon2-v8.recipient-field.sha512.v1\0";

#[derive(Zeroize, ZeroizeOnDrop)]
pub struct Keys {
    pub spend: [u8; 32],
    pub view: [u8; 32],
    pub encryption: [u8; 32],
    pub diversifier: [u8; 32],
}

impl Keys {
    pub fn derive(root: &[u8; 32]) -> Self {
        let subkey = |label: &[u8]| {
            let input = Zeroizing::new([label, root].concat());
            let bytes = Zeroizing::new(expand_to_length(b"wallet-hkdf", &input, 32));
            bytes.as_slice().try_into().expect("32-byte subkey")
        };
        Self {
            spend: subkey(b"spend"),
            view: subkey(b"view"),
            encryption: subkey(b"enc"),
            diversifier: subkey(b"derive"),
        }
    }

    pub fn address(&self) -> Result<String, Error> {
        let index = ADDRESS_INDEX.to_le_bytes();
        let diversifier: [u8; 32] = Sha256::new()
            .chain_update(b"diversifier")
            .chain_update(self.diversifier)
            .chain_update(index)
            .finalize()
            .into();
        let recipient = blake2b_384_domain_hash(
            domains::WALLET_RECIPIENT_KEY_V3,
            [self.view.as_slice(), &diversifier],
        );
        let words = recipient_words(&recipient[..32])?;
        let auth = authorization(&self.spend)?;
        let seed = Zeroizing::new(
            [
                b"addr-seed".as_slice(),
                &self.encryption,
                &diversifier,
                &index,
            ]
            .concat(),
        );
        let public = MlKemKeyPair::generate_deterministic(&seed).public_key();

        let mut payload = Vec::with_capacity(1663);
        payload.push(5);
        payload.extend_from_slice(&CRYPTO_SUITE_ETA.to_le_bytes());
        payload.extend_from_slice(&index);
        for word in words.into_iter().chain(auth) {
            payload.extend_from_slice(&word.to_le_bytes());
        }
        payload.extend_from_slice(public.as_bytes());
        bech32::encode("shca", payload.to_base32(), Variant::Bech32m).map_err(|_| Error::Internal)
    }
}

fn recipient_words(recipient: &[u8]) -> Result<[u64; 4], Error> {
    let modulus = u128::from(GOLDILOCKS_MODULUS);
    let maximum = u128::MAX - (u128::MAX % modulus + 1) % modulus;
    let mut words = [0u64; 4];
    for (lane, word) in words.iter_mut().enumerate() {
        let mut attempt = 0u64;
        loop {
            let digest = Sha512::new()
                .chain_update(RECIPIENT_DOMAIN)
                .chain_update(recipient)
                .chain_update((lane as u64).to_le_bytes())
                .chain_update(attempt.to_le_bytes())
                .finalize();
            let candidate = u128::from_le_bytes(digest[..16].try_into().unwrap());
            if candidate <= maximum {
                *word = (candidate % modulus) as u64;
                break;
            }
            attempt = attempt.checked_add(1).ok_or(Error::Internal)?;
        }
    }
    if words == [0; 4] {
        return Err(Error::Internal);
    }
    Ok(words)
}

// Native little-endian base-p encoding, padded to seven sponge inputs.
fn authorization(spend: &[u8; 32]) -> Result<[u64; 7], Error> {
    let mut quotient = Zeroizing::new(core::array::from_fn::<_, 4, _>(|i| {
        u64::from_le_bytes(spend[i * 8..(i + 1) * 8].try_into().unwrap())
    }));
    let modulus = u128::from(GOLDILOCKS_MODULUS);
    let mut words = Zeroizing::new([0u64; 7]);
    for word in &mut words[..5] {
        let mut remainder = 0u128;
        for limb in quotient.iter_mut().rev() {
            let dividend = (remainder << 64) | u128::from(*limb);
            *limb = (dividend / modulus) as u64;
            remainder = dividend % modulus;
        }
        *word = remainder as u64;
    }
    if *quotient != [0; 4] || words[0] == 0 {
        return Err(Error::Internal);
    }
    let auth = poseidon2_width16_sponge(SINGLE_KEY_DOMAIN, &words.map(Felt::from_u64))
        .map_err(|_| Error::Internal)?
        .map(|word| word.as_canonical_u64());
    if auth[..4] == [0; 4] {
        return Err(Error::Internal);
    }
    Ok(auth)
}

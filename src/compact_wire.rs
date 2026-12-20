//! Public, wallet-independent projection. Blocks stay in height order.
//! Transfers are ordered within a block. Mature rewards enter the note tree
//! after the transfers of their release block, in order of creation.
use codec::{Decode, DecodeWithMemTracking, Encode};
use protocol_shielded_pool::poseidon2_v8_coinbase::Poseidon2V8CoinbaseNoteOpening;
use transaction_circuit::private_spend::Digest;

#[derive(Encode, Decode, DecodeWithMemTracking)]
pub struct Block {
    pub hash: [u8; 32],
    pub rewards: Vec<(Digest, Poseidon2V8CoinbaseNoteOpening)>,
    pub transfers: Vec<Transfer>,
}

#[derive(Encode, Decode, DecodeWithMemTracking)]
pub struct Transfer {
    pub id: [u8; 48],
    pub nullifiers: [Digest; 2],
    pub commitments: [Digest; 2],
    pub ciphertexts: [Vec<u8>; 2],
}

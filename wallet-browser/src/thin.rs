//! Opt-in delegated discovery. Only the primary address's ML-KEM key and
//! public recipient tag leave the wallet. The node supplies an untrusted
//! snapshot. Nothing here installs its tree or tip in the verified wallet.
use super::{
    session::Session,
    spend,
    thin_wire::{Output, Snapshot, FORMAT, MAX_BYTES},
    Error, Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chacha20poly1305::{
    aead::{Aead, AeadCore, KeyInit, OsRng},
    ChaCha20Poly1305,
};
use codec::{Decode, DecodeWithMemLimit, DecodeWithMemTracking, Encode};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use synthetic_crypto::private_note_payload::NoteState;
use transaction_circuit::{
    constants::{FIELD_MODULUS_U64, MAX_IN_CIRCUIT_VALUE},
    private_spend::{self as relation, Digest, Note},
    smallwood_poseidon2_v8_coinbase::poseidon2_v8_note_tree_compress as compress,
};
use wallet::{
    poseidon2_v8_sync::{
        encode_private_spend_candidate_action, project_private_spend_candidate_action,
        Poseidon2V8OwnedNoteView,
    },
    private_spend::{recover_private_spend_note, IssuedPrivateSpendAddresses},
    private_spend_build::{
        self as build, OutputRequest, SpendInput, SpendOperation, SpendReference,
    },
    ShieldedAddress, WalletStore,
};
use zeroize::Zeroizing;

#[derive(Encode, Decode, DecodeWithMemTracking)]
struct Attempt {
    id: [u8; 48],
    nullifiers: [Digest; 2],
    inputs: u8,
    acknowledged: bool,
}

struct Inventory {
    root: Digest,
    notes: Vec<Poseidon2V8OwnedNoteView>,
    immature: u128,
    maturity: Option<u64>,
    spent: BTreeSet<Digest>,
    transactions: BTreeMap<[u8; 48], [Digest; 2]>,
}

#[derive(Default)]
pub struct State {
    attempts: Vec<Attempt>,
    inventory: Option<Inventory>,
}

fn cipher(store: &WalletStore) -> Result<ChaCha20Poly1305> {
    local_cipher(
        store,
        #[cfg(not(feature = "testnet"))]
        "hegemon.smzl.thin.local-reservations.v1",
        #[cfg(feature = "testnet")]
        "hegemon.testnet.4a815cc3.thin.local-reservations.v1",
    )
}

pub(super) fn local_cipher(store: &WalletStore, context: &str) -> Result<ChaCha20Poly1305> {
    let keys = store.derived_keys()?.ok_or("locked")?;
    let seed = Zeroizing::new(keys.spend.to_bytes());
    let key = Zeroizing::new(blake3::derive_key(context, seed.as_slice()));
    Ok(ChaCha20Poly1305::new((&*key).into()))
}

impl State {
    pub fn open(store: &WalletStore, ledger: Option<String>) -> Result<Self> {
        let Some(encoded) = ledger else {
            return Ok(Self::default());
        };
        if encoded.len() > 2 << 20 {
            return Err(Error("storage"));
        }
        let data = STANDARD.decode(encoded).map_err(|_| "storage")?;
        let (nonce, body) = data.split_at_checked(12).ok_or("storage")?;
        let decrypted = Zeroizing::new(
            cipher(store)?
                .decrypt(nonce.into(), body)
                .map_err(|_| "storage")?,
        );
        let mut bytes = decrypted.as_slice();
        let attempts =
            Vec::<Attempt>::decode_with_mem_limit(&mut bytes, 2 << 20).map_err(|_| "storage")?;
        if !bytes.is_empty()
            || attempts.is_empty()
            || attempts.iter().any(|a| !(1..=2).contains(&a.inputs))
        {
            return Err(Error("storage"));
        }
        Ok(Self {
            attempts,
            inventory: None,
        })
    }

    fn seal(&self, store: &WalletStore) -> Result<String> {
        let nonce = ChaCha20Poly1305::generate_nonce(&mut OsRng);
        let bytes = Zeroizing::new(self.attempts.encode());
        let mut file = nonce.to_vec();
        file.extend(
            cipher(store)?
                .encrypt(&nonce, bytes.as_slice())
                .map_err(|_| "storage")?,
        );
        let data = STANDARD.encode(file);
        if data.len() > 2 << 20 {
            return Err(Error("storage"));
        }
        Ok(data)
    }
    // A verified rescan must remember payments made from Thin or Compact. Only
    // independently consumed inputs clear the interlock in the other modes.
    pub fn blocks_local_send(&self, store: &WalletStore) -> Result<bool> {
        if self.attempts.is_empty() {
            return Ok(false);
        }
        let mut spent = BTreeSet::new();
        for n in store.private_spend_notes()? {
            if n.spent {
                spent.insert(n.nullifier);
            }
        }
        for n in store.poseidon2_v8_owned_notes()? {
            if n.spent {
                spent.insert(n.nullifier);
            }
        }
        Ok(self
            .attempts
            .iter()
            .any(|a| !a.real().all(|nf| spent.contains(nf))))
    }
}
impl Attempt {
    fn real(&self) -> impl Iterator<Item = &Digest> {
        self.nullifiers[..self.inputs as usize].iter()
    }
}

pub fn scan_key(s: &Session) -> Result<Value> {
    let keys = s.store.derived_keys()?.ok_or("locked")?;
    let primary = keys.poseidon2_v8_address(0)?;
    let key = Zeroizing::new(primary.secret_key().to_bytes());
    let tag = keys.poseidon2_v8_recipient_words(0)?;
    Ok(
        json!({"key":STANDARD.encode(key.as_slice()),"recipient":format!("0x{}",hex::encode(tag.encode()))}),
    )
}

pub(super) fn canonical(d: &Digest) -> bool {
    d.iter().all(|x| *x < FIELD_MODULUS_U64)
}

pub fn accept(s: &mut Session, snapshot: String) -> Result<Value> {
    if s.thin.inventory.is_some() || snapshot.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err(Error("thin"));
    }
    let bytes = STANDARD.decode(snapshot).map_err(|_| "thin")?;
    let mut input = bytes.as_slice();
    let data = Snapshot::decode_with_mem_limit(&mut input, 24 << 20).map_err(|_| "thin")?;
    if !input.is_empty() || bytes.len() > MAX_BYTES {
        return Err(Error("thin"));
    }
    accept_snapshot(s, data)
}

// The Compact worker builds the snapshot itself. Apply identical checks to
// ownership, maturity, witnesses and pending payments for both sources.
pub(super) fn accept_snapshot(s: &mut Session, data: Snapshot) -> Result<Value> {
    if s.thin.inventory.is_some()
        || data.format != FORMAT
        || (data.height as u64, data.hash) != s.target
        || !canonical(&data.root)
        || data.leaves > 1 << 32
    {
        return Err(Error("thin"));
    }
    let keys = s.store.derived_keys()?.ok_or("locked")?;
    let chain = s.authority.context().chain_id();
    let issued = IssuedPrivateSpendAddresses::default();
    let relation = relation::relation_digest()[..48].try_into().unwrap();
    let mut inv = Inventory {
        root: data.root,
        notes: vec![],
        immature: 0,
        maturity: None,
        spent: BTreeSet::new(),
        transactions: BTreeMap::new(),
    };
    for (id, nfs) in data.spends {
        if inv.transactions.insert(id, nfs).is_some()
            || !nfs.iter().all(|nf| canonical(nf) && inv.spent.insert(*nf))
        {
            return Err(Error("thin"));
        }
    }
    let mut positions = BTreeSet::new();
    let mut commitments = BTreeSet::new();
    for item in data.matches {
        let height = u64::from(item.height);
        if item.height == 0
            || item.height > data.height
            || item.block == [0; 32]
            || (item.height == data.height && item.block != data.hash)
            || !canonical(&item.commitment)
            || !commitments.insert(item.commitment)
        {
            return Err(Error("thin"));
        }
        let reward = matches!(item.output, Output::Reward(_));
        let opening = match item.output {
            Output::Reward(n) => Note {
                value: n.value,
                asset_id: n.asset_id,
                recipient_key: n.recipient_key,
                authorization_key: n.authorization_key,
                rho: n.rho,
                randomness: n.randomness,
            },
            Output::Transfer { slot, ciphertext } => {
                if slot > 1 {
                    return Err(Error("thin"));
                }
                let recovered = recover_private_spend_note(
                    &keys,
                    &issued,
                    relation,
                    chain,
                    slot,
                    item.commitment,
                    &ciphertext,
                )?
                .ok_or("thin")?;
                if !matches!(recovered.payload.state, NoteState::Ordinary { .. }) {
                    continue;
                }
                let n = &recovered.payload.note;
                Note {
                    value: n.value,
                    asset_id: n.asset_id,
                    recipient_key: n.recipient_key,
                    authorization_key: n.authorization_key,
                    rho: n.rho,
                    randomness: n.randomness,
                }
            }
        };
        if opening.asset_id != 0
            || u128::from(opening.value) > MAX_IN_CIRCUIT_VALUE
            || opening.recipient_key != keys.poseidon2_v8_recipient_words(0)?
            || relation::note_commitment(opening).ok() != Some(item.commitment)
        {
            return Err(Error("thin"));
        }
        let immature =
            reward && !protocol_versioning::coinbase_mature_in_block(height, s.target.0 + 1);
        if immature != item.witness.is_none() {
            return Err(Error("thin"));
        }
        let (position, path) = item.witness.unwrap_or_default();
        let mut view = Poseidon2V8OwnedNoteView {
            opening,
            commitment: item.commitment,
            position: u64::from(position),
            path,
            anchor: data.root,
            diversifier_index: 0,
            nullifier: [0; 7],
            spent: false,
            created_height: height,
            created_block_hash: item.block,
        };
        let (_, legacy) = view.spending_authority(&keys, chain)?;
        if legacy != reward {
            return Err(Error("thin"));
        }
        if immature {
            inv.immature += u128::from(opening.value);
            let at = protocol_versioning::coinbase_maturity_height(height).ok_or("thin")?;
            inv.maturity = Some(inv.maturity.unwrap_or(at).min(at));
            continue;
        }
        if view.position >= data.leaves || !positions.insert(position) {
            return Err(Error("thin"));
        }
        let mut node = item.commitment;
        for (level, sibling) in path.iter().enumerate() {
            if !canonical(sibling) {
                return Err(Error("thin"));
            }
            node = if position >> level & 1 == 0 {
                compress(node, *sibling)
            } else {
                compress(*sibling, node)
            };
        }
        // Internal consistency only. A scan server can still fabricate a root.
        if node != data.root {
            return Err(Error("witness"));
        }
        let nf = relation::real_nullifier(keys.spend.poseidon2_v8_words()?, position, opening)
            .map_err(|_| "thin")?;
        view.nullifier = nf;
        if !inv.spent.contains(&nf) && opening.value > 0 {
            inv.notes.push(view);
        }
    }
    s.thin.inventory = Some(inv);
    balance(s)
}

fn other_pending(s: &Session) -> Result<bool> {
    Ok(
        s.store.private_spend_balance()?.ordinary_reserved.notes != 0
            || s.store
                .private_spend_attempts()?
                .iter()
                .any(|a| a.mined_in.is_none() && !a.inputs_consumed),
    )
}

pub fn balance(s: &Session) -> Result<Value> {
    let inv = s.thin.inventory.as_ref().ok_or("incomplete")?;
    let mut included = 0;
    let mut pending = vec![];
    let mut reserved = BTreeSet::new();
    for a in &s.thin.attempts {
        if inv.transactions.get(&a.id) == Some(&a.nullifiers) {
            included += 1;
        } else {
            // Missing or conflicting history cannot cancel an exported payment.
            reserved.extend(a.real().copied());
            pending.push(a);
        }
    }
    let mut available = 0u128;
    let mut held = 0u128;
    let mut notes = 0;
    for n in &inv.notes {
        if reserved.contains(&n.nullifier) {
            held += u128::from(n.opening.value)
        } else {
            available += u128::from(n.opening.value);
            notes += 1;
        }
    }
    if held + available + inv.immature > 2_100_000_000_000_000 {
        return Err(Error("thin"));
    }
    Ok(
        json!({"height":s.target.0,"available":available.to_string(),"reserved":held.to_string(),
        "notes":notes,"immature":inv.immature.to_string(),"maturity":inv.maturity,"included":included,
        "pending":pending.len(),"attempt":pending.first().map(|a|hex::encode(a.id)),
        "uncertain":pending.iter().filter(|a|!a.acknowledged).count(),"otherPending":other_pending(s)?}),
    )
}

pub fn pay(s: &mut Session, recipient: &str, amount: &str, fee: &str) -> Result<Value> {
    let b = balance(s)?;
    if b["pending"] != 0 || other_pending(s)? {
        return Err(Error("pending"));
    }
    let inv = s.thin.inventory.as_ref().ok_or("incomplete")?;
    let (amount, fee) = (spend::atoms(amount)?, spend::atoms(fee)?);
    let needed = amount.checked_add(fee).ok_or("amount")?;
    if amount == 0 || s.target.0 == 0 {
        return Err(Error("amount"));
    }
    let dest = ShieldedAddress::decode(recipient).map_err(|_| "address")?;
    if dest.encode()? != recipient {
        return Err(Error("address"));
    }
    let context = s.authority.context();
    s.authority.authorize_current(s.target.0 + 1)?;
    s.store.require_launch_context(context)?;
    let reference = SpendReference {
        chain_id: context.chain_id(),
        parent_height: s.target.0,
        parent_hash: s.target.1,
        merkle_root: inv.root,
    };
    let keys = s.store.derived_keys()?.ok_or("locked")?;
    let values: Vec<_> = inv.notes.iter().map(|n| n.opening.value).collect();
    let (a, b, total) = spend::select(&values, needed)?;
    let input = |i: usize| SpendInput::from_owned_note(&inv.notes[i], &keys, context.chain_id());
    let prepared = build::prepare(
        reference,
        fee,
        [
            input(a)?,
            match b {
                Some(i) => input(i)?,
                None => SpendInput::dummy()?,
            },
        ],
        [
            OutputRequest {
                recipient: dest,
                value: amount,
            },
            OutputRequest {
                recipient: s.store.primary_address()?,
                value: total - needed,
            },
        ],
        SpendOperation::Ordinary,
    )?;
    let nfs = prepared.public_statement().nullifiers;
    if nfs[0] != inv.notes[a].nullifier || b.is_some_and(|i| nfs[1] != inv.notes[i].nullifier) {
        return Err(Error("witness"));
    }
    let start = std::time::Instant::now();
    // The pinned library generates and verifies our own proof locally.
    #[cfg(not(feature = "testnet"))]
    let carrier = prepared.prove_authorized(context).map_err(|_| "proof")?;
    #[cfg(feature = "testnet")]
    let carrier = prepared.prove_local_candidate().map_err(|_| "proof")?;
    let proof_ms = start.elapsed().as_millis() as u64;
    let action = encode_private_spend_candidate_action(context, &carrier)?;
    let (id, carrier) = project_private_spend_candidate_action(&action)?;
    #[cfg(not(feature = "testnet"))]
    let request =
        wallet::private_spend_rpc::prepare_submit_request(context, s.target.0 + 1, &carrier)?;
    #[cfg(feature = "testnet")]
    let request = wallet::private_spend_rpc::prepare_submit_request_local_candidate(
        &s.authority,
        s.target.0 + 1,
        &carrier,
    )?;
    s.thin.attempts.push(Attempt {
        id,
        nullifiers: nfs,
        inputs: if b.is_some() { 2 } else { 1 },
        acknowledged: false,
    });
    let attempt: [u8; 32] = id[..32].try_into().unwrap();
    s.sent = Some((attempt, id));
    // The worker must commit the encrypted reservation before release.
    Ok(
        json!({"id":format!("0x{}",hex::encode(id)),"attempt":hex::encode(attempt),"request":request,
        "proofMs":proof_ms,"ledger":s.thin.seal(&s.store)?}),
    )
}

pub fn ack(s: &mut Session, expected: [u8; 48]) -> Result<Value> {
    let a = s.thin.attempts.last_mut().ok_or("invalid")?;
    if a.id != expected || a.acknowledged {
        return Err(Error("invalid"));
    }
    a.acknowledged = true;
    let mut result = balance(s)?;
    result["ledger"] = Value::String(s.thin.seal(&s.store)?);
    Ok(result)
}

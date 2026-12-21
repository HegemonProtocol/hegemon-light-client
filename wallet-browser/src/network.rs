//! The worker selects a network before making any RPC requests. Only an
//! authority verified against that network's embedded pins can construct a spend.
use crate::session::{hex_bytes, Error, Result, GENESIS, MANIFEST};
use serde::Deserialize;
use serde_json::Value;
use wallet::{
    poseidon2_v8_sync::{
        encode_private_spend_candidate_action, project_private_spend_candidate_action,
        LaunchWalletContext,
    },
    private_spend_build::PreparedPrivateSpend,
    private_spend_rpc::{
        self as rpc, DevelopmentPrivateSpendAuthority, SourcePrivateSpendAuthority,
    },
    WalletStore,
};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Network {
    Mainnet,
    Testnet,
}

impl Network {
    pub fn genesis(self) -> &'static str {
        match self {
            Self::Mainnet => GENESIS,
            Self::Testnet => "0x4a815cc3651a6c042e6b088b7aaeba73eb9328792cd8bb242a909e1eab99c279",
        }
    }

    // Preserve the domains used by the previous per-network builds.
    pub fn cache_domain(self) -> &'static str {
        match self {
            Self::Mainnet => "hegemon.smzl.compact.cursor.v1",
            Self::Testnet => "hegemon.testnet.4a815cc3.compact.cursor.v1",
        }
    }

    pub fn ledger_domain(self) -> &'static str {
        match self {
            Self::Mainnet => "hegemon.smzl.thin.local-reservations.v1",
            Self::Testnet => "hegemon.testnet.4a815cc3.thin.local-reservations.v1",
        }
    }

    pub fn verify(
        self,
        genesis: &str,
        mut config: Value,
        parameters: &Value,
        height: u64,
    ) -> Result<Authority> {
        if genesis != self.genesis() {
            return Err(Error("network"));
        }
        let expected = hex_bytes(self.genesis())?;
        let actual = hex_bytes(genesis)?;
        match self {
            Self::Mainnet => SourcePrivateSpendAuthority::from_verified_node(
                MANIFEST, expected, actual, &config, parameters, height,
            )
            .map(Authority::Mainnet),
            Self::Testnet => {
                // Chromium JSON carries large u64s as strings. Restore only
                // these limbs before comparing the exact development manifest.
                let root = config
                    .pointer_mut("/networkManifest/development_candidate/note_genesis_root")
                    .and_then(Value::as_array_mut)
                    .ok_or("network")?;
                for limb in root {
                    if let Some(text) = limb.as_str() {
                        *limb = Value::from(text.parse::<u64>().map_err(|_| "network")?);
                    }
                }
                DevelopmentPrivateSpendAuthority::from_verified_node(
                    include_bytes!("../testnet.json"),
                    expected,
                    actual,
                    &config,
                    parameters,
                    height,
                )
                .map(|token| Authority::Testnet(Box::new(token)))
            }
        }
        .map_err(|_| Error("network"))
    }
}

// Carry the verified capability through initialization, scanning, proving
// and submission. A failed production check never tries the development path.
pub enum Authority {
    Mainnet(SourcePrivateSpendAuthority),
    Testnet(Box<DevelopmentPrivateSpendAuthority>),
}

impl Authority {
    pub fn network(&self) -> Network {
        match self {
            Self::Mainnet(_) => Network::Mainnet,
            Self::Testnet(_) => Network::Testnet,
        }
    }

    pub fn context(&self) -> LaunchWalletContext {
        match self {
            Self::Mainnet(token) => token.context(),
            Self::Testnet(token) => token.context(),
        }
    }

    pub fn initialize(&self, store: &WalletStore) -> Result<()> {
        match self {
            Self::Mainnet(token) => store.initialize_private_spend_source_context(token),
            Self::Testnet(token) => store.initialize_private_spend_development_context(token),
        }?;
        Ok(())
    }

    pub fn prove(&self, prepared: &PreparedPrivateSpend, height: u64) -> Result<([u8; 48], Value)> {
        let context = self.context();
        let public = prepared.public_statement();
        if public.chain_id != context.chain_id()
            || public.reference_parent_height.checked_add(1) != Some(height)
        {
            return Err(Error("network"));
        }
        let carrier = match self {
            Self::Mainnet(token) => {
                token.authorize_current(height)?;
                prepared.prove_authorized(context)
            }
            Self::Testnet(token) => {
                token.authorize_current(height)?;
                prepared.prove_local_candidate()
            }
        }
        .map_err(|_| "proof")?;
        let action = encode_private_spend_candidate_action(context, &carrier)?;
        let (id, carrier) = project_private_spend_candidate_action(&action)?;
        let request = match self {
            Self::Mainnet(_) => rpc::prepare_submit_request(context, height, &carrier),
            Self::Testnet(token) => {
                rpc::prepare_submit_request_local_candidate(token, height, &carrier)
            }
        }?;
        Ok((id, request))
    }
}

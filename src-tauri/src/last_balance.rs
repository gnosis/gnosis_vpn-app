use crate::types::BalanceResponse;

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

pub const FILE_NAME: &str = "last_balance.json";

/// The last balance the daemon reported, kept in `app_config_dir/last_balance.json`:
/// a fresh worker withholds its balance for the first seconds, and this fills that gap.
pub struct LastBalanceStore {
    balance: Mutex<Option<BalanceResponse>>,
    path: PathBuf,
}

impl LastBalanceStore {
    pub fn load(path: PathBuf) -> Self {
        let balance = match std::fs::read(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => {
                tracing::warn!(target: "balance", path = %path.display(), error = %e, "cannot read last balance");
                None
            }
            Ok(bytes) => serde_json::from_slice(&bytes)
                .inspect_err(|e| {
                    tracing::warn!(target: "balance", path = %path.display(), error = %e, "cannot parse last balance")
                })
                .ok(),
        };
        Self {
            balance: Mutex::new(balance),
            path,
        }
    }

    pub fn current(&self) -> Option<BalanceResponse> {
        self.lock().clone()
    }

    /// Stands in the remembered balance while the daemon has none, and remembers the one it has.
    pub fn fill(
        &self,
        polled: Result<Option<BalanceResponse>, String>,
    ) -> Result<Option<BalanceResponse>, String> {
        match polled {
            Ok(Some(balance)) => {
                self.remember(&balance);
                Ok(Some(balance))
            }
            Ok(None) => Ok(self.current()),
            Err(e) => Err(e),
        }
    }

    fn remember(&self, balance: &BalanceResponse) {
        // The funding levels go stale while the app is closed; the status poll carries live ones.
        let kept = BalanceResponse {
            funding_status: None,
            ..balance.clone()
        };
        let mut guard = self.lock();
        if guard.as_ref() == Some(&kept) {
            return;
        }
        if let Err(e) = persist(&self.path, &kept) {
            tracing::warn!(target: "balance", path = %self.path.display(), error = %e, "cannot save last balance");
        }
        *guard = Some(kept);
    }

    fn lock(&self) -> MutexGuard<'_, Option<BalanceResponse>> {
        self.balance.lock().unwrap_or_else(|e| e.into_inner())
    }
}

// write-then-rename keeps the previous file intact if the app dies mid-write
fn persist(path: &Path, balance: &BalanceResponse) -> Result<(), String> {
    let json = serde_json::to_string(balance).map_err(|e| e.to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp_path = path.with_extension("json.tmp");
    std::fs::write(&tmp_path, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp_path, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use gnosis_vpn_ipc as ipc;
    use std::sync::atomic::{AtomicU32, Ordering};

    static TEST_DIR_COUNTER: AtomicU32 = AtomicU32::new(0);

    fn temp_path() -> PathBuf {
        let unique = format!(
            "gnosis_vpn_last_balance_test_{}_{}",
            std::process::id(),
            TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        std::env::temp_dir().join(unique).join(FILE_NAME)
    }

    const WITH_CAPACITY: &str =
        include_str!("../../src/services/fixtures/balance_response_with_capacity.json");
    const WITH_FUNDING_LEVELS: &str =
        include_str!("../../src/services/fixtures/balance_response_with_issues.json");

    fn balance(safe_wei: u128) -> BalanceResponse {
        let mut balance: BalanceResponse =
            serde_json::from_str(WITH_CAPACITY).expect("fixture parses");
        balance.safe = ipc::Balance::from_wei(safe_wei);
        balance
    }

    #[test]
    fn nothing_is_remembered_on_a_first_run() {
        let store = LastBalanceStore::load(temp_path());
        assert_eq!(store.fill(Ok(None)), Ok(None));
    }

    #[test]
    fn a_polled_balance_survives_a_restart() {
        let path = temp_path();
        let polled = balance(7);
        let store = LastBalanceStore::load(path.clone());
        assert_eq!(
            store.fill(Ok(Some(polled.clone()))),
            Ok(Some(polled.clone()))
        );

        let restarted = LastBalanceStore::load(path);
        let filled = restarted
            .fill(Ok(None))
            .expect("no error")
            .expect("remembered");
        assert_eq!(filled.safe, polled.safe);
        assert_eq!(filled.capacity_allocations, polled.capacity_allocations);
    }

    #[test]
    fn the_remembered_balance_carries_no_funding_levels() {
        let path = temp_path();
        let polled: BalanceResponse =
            serde_json::from_str(WITH_FUNDING_LEVELS).expect("fixture parses");
        assert!(
            polled.funding_status.is_some(),
            "fixture has funding levels"
        );
        LastBalanceStore::load(path.clone())
            .fill(Ok(Some(polled)))
            .expect("no error");

        let remembered = LastBalanceStore::load(path).current().expect("remembered");
        assert_eq!(remembered.funding_status, None);
    }

    #[test]
    fn the_daemons_balance_wins_over_the_remembered_one() {
        let store = LastBalanceStore::load(temp_path());
        store.fill(Ok(Some(balance(7)))).expect("no error");
        let fresh = balance(9);
        assert_eq!(store.fill(Ok(Some(fresh.clone()))), Ok(Some(fresh)));
        assert_eq!(
            store.current().map(|b| b.safe),
            Some(ipc::Balance::from_wei(9))
        );
    }

    #[test]
    fn a_poll_error_is_not_papered_over() {
        let store = LastBalanceStore::load(temp_path());
        store.fill(Ok(Some(balance(7)))).expect("no error");
        assert_eq!(store.fill(Err("boom".to_string())), Err("boom".to_string()));
    }

    #[test]
    fn a_corrupt_file_is_ignored() {
        let path = temp_path();
        std::fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        std::fs::write(&path, "{ not json").expect("write");
        assert!(LastBalanceStore::load(path).current().is_none());
    }
}

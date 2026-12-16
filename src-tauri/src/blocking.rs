//! Run blocking work (PBKDF2, file crypto, disk scans, subprocesses, TCP probes, keychain) off the UI thread.
//!
//! Tauri runs a plain `fn` command on the main thread, so anything slow in one freezes the window.
//! An `async fn` command runs on the async runtime instead, and `run` moves the blocking part onto
//! the runtime's blocking pool. Do not hold a `std::sync::Mutex` guard across the `.await` of `run`:
//! lock inside the closure, or copy what you need out of the lock first.

/// Run `work` on the blocking pool and return its result.
pub async fn run<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("Background task failed: {e}"))?
}

/// Like `run`, for work that cannot fail by itself.
pub async fn run_infallible<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    run(move || Ok(work())).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn work_runs_off_the_calling_thread() {
        let caller = thread::current().id();
        let worker = tauri::async_runtime::block_on(run_infallible(|| thread::current().id())).unwrap();
        assert_ne!(caller, worker);
    }

    #[test]
    fn errors_pass_through() {
        let result: Result<(), String> = tauri::async_runtime::block_on(run(|| Err("nope".to_string())));
        assert_eq!(result.unwrap_err(), "nope");
    }

    #[test]
    fn a_panic_becomes_an_error_instead_of_crashing() {
        let result: Result<(), String> = tauri::async_runtime::block_on(run(|| panic!("boom")));
        assert!(result.unwrap_err().starts_with("Background task failed"));
    }
}

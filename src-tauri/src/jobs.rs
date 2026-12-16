//! Long-running work (ffmpeg, large file encryption) that reports progress and can be cancelled.
//!
//! The web view picks a job id, passes it with the request, listens for `job-progress` events with
//! that id, and calls `job_cancel` with it. A cancelled job stops at its next check and cleans up
//! after itself (ffmpeg is killed and its partial output removed; encryption drops its temp file).

use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

const EVENT_PROGRESS: &str = "job-progress";

#[derive(Default)]
pub struct Jobs {
    running: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

/// Removes the job from the registry when the work ends, however it ends.
pub struct JobGuard<'a> {
    jobs: &'a Jobs,
    id: String,
    cancelled: Arc<AtomicBool>,
}

impl JobGuard<'_> {
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    pub fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancelled)
    }
}

impl Drop for JobGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut running) = self.jobs.running.lock() {
            running.remove(&self.id);
        }
    }
}

impl Jobs {
    pub fn start(&self, id: &str) -> JobGuard<'_> {
        let cancelled = Arc::new(AtomicBool::new(false));
        if let Ok(mut running) = self.running.lock() {
            running.insert(id.to_string(), Arc::clone(&cancelled));
        }
        JobGuard { jobs: self, id: id.to_string(), cancelled }
    }

    /// True if a job with this id was running.
    pub fn cancel(&self, id: &str) -> bool {
        match self.running.lock().ok().and_then(|r| r.get(id).cloned()) {
            Some(flag) => {
                flag.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressEvent<'a> {
    job_id: &'a str,
    /// 0 to 100.
    percent: f64,
}

/// Tell the web view how far a job is. Failures are ignored: progress is cosmetic.
pub fn emit_progress(app: &AppHandle, job_id: &str, percent: f64) {
    let _ = app.emit(EVENT_PROGRESS, ProgressEvent { job_id, percent: percent.clamp(0.0, 100.0) });
}

/// Throttles progress to whole-percent steps so a big file does not flood the event channel.
pub struct PercentSteps {
    last: i64,
}

impl PercentSteps {
    pub fn new() -> Self {
        Self { last: -1 }
    }

    /// Returns the percent to report, or None when it has not moved a whole step.
    pub fn step(&mut self, percent: f64) -> Option<f64> {
        let whole = percent.floor() as i64;
        if whole > self.last {
            self.last = whole;
            Some(whole as f64)
        } else {
            None
        }
    }
}

impl Default for PercentSteps {
    fn default() -> Self {
        Self::new()
    }
}

#[tauri::command]
pub fn job_cancel(job_id: String, jobs: State<'_, Jobs>) -> bool {
    jobs.cancel(&job_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_flags_a_running_job_and_the_guard_unregisters_it() {
        let jobs = Jobs::default();
        {
            let guard = jobs.start("a");
            assert!(!guard.is_cancelled());
            assert!(jobs.cancel("a"));
            assert!(guard.is_cancelled());
        }
        assert!(!jobs.cancel("a"), "finished jobs cannot be cancelled");
        assert!(!jobs.cancel("never-started"));
    }

    #[test]
    fn progress_is_reported_once_per_whole_percent() {
        let mut steps = PercentSteps::new();
        assert_eq!(steps.step(0.2), Some(0.0));
        assert_eq!(steps.step(0.9), None);
        assert_eq!(steps.step(1.0), Some(1.0));
        assert_eq!(steps.step(3.5), Some(3.0));
        assert_eq!(steps.step(3.9), None);
        assert_eq!(steps.step(2.0), None, "never goes backwards");
    }
}

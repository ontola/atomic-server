//! How slow this machine is right now, for the tests that bound a time.
//!
//! A bound in seconds is right on a quiet machine and wrong on a busy one:
//! the CI runner builds and tests several things at once, and a search that
//! takes 3 s alone took 7 s there. Raising the number until it stops
//! failing makes the test say less. So a test times a fixed piece of work
//! ([`lap`]) next to what it measures, and its bound grows by as much as the
//! lap was slower than on a quiet machine. A quiet or fast machine gets the
//! bound as written, never less.

use std::time::{Duration, Instant};

/// What a lap takes in an unoptimized build on a quiet machine. An optimized
/// build is far below it, so its bounds stay as written.
const QUIET_LAP: Duration = Duration::from_millis(100);

/// A fixed piece of work on one thread: arithmetic the compiler must do.
fn lap() -> Duration {
    let started = Instant::now();
    let mut n: u64 = 1;
    for i in 0..LAPS {
        n = std::hint::black_box(n.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(i));
    }
    std::hint::black_box(n);
    started.elapsed()
}

const LAPS: u64 = 100_000_000;

/// The pace of the machine around one measurement.
pub(crate) struct Pace(Duration);

impl Pace {
    /// Call just before the work that is measured.
    pub(crate) fn start() -> Self {
        Self(lap())
    }

    /// Call just after it: how long the work may have taken, where `quiet`
    /// is what it may take on a quiet machine. The slower of the laps before
    /// and after counts, so a burst of other work during it is seen.
    pub(crate) fn allow(&self, quiet: Duration) -> Duration {
        let lap = self.0.max(lap());
        let slower = lap.as_secs_f64() / QUIET_LAP.as_secs_f64();
        quiet.mul_f64(slower.max(1.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bound_never_shrinks_and_a_lap_is_short() {
        let pace = Pace::start();
        let quiet = Duration::from_secs(3);
        assert!(pace.allow(quiet) >= quiet);
        println!("PACE lap {:?}", lap());
        // Short enough to run around every measurement.
        assert!(lap() < Duration::from_secs(5));
    }
}

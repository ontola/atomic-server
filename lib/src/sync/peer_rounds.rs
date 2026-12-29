//! When a peer link compares the drive again. A `SYNC` with every version
//! vector is the catch-up path for what live frames do not carry, such as a
//! write that came from another peer, so a link asks every two seconds. Two
//! devices that are level have nothing to find that way: then a link only asks
//! once in a while, until something is written here or the peer asks again.

use std::time::Duration;
use web_time::Instant;

/// An answer does not say which `SYNC` it is about. It counts as one about what
/// is stored now when nothing was written for this long before it.
const SETTLED: Duration = Duration::from_secs(10);
/// How often a level link asks anyway, for what was missed after all.
const SAFETY: Duration = Duration::from_secs(30);

pub(crate) struct Rounds {
    /// The write counter of the store when it was last looked at, and when it
    /// was last seen to change.
    writes: u64,
    written: Instant,
    /// The peer said that neither side lacks anything.
    level: bool,
    asked: Option<Instant>,
}

impl Rounds {
    pub fn new() -> Self {
        Self {
            writes: 0,
            written: Instant::now(),
            level: false,
            asked: None,
        }
    }

    /// As if nothing was written here for a while.
    #[cfg(test)]
    pub fn settled_for_test(writes: u64) -> Self {
        let mut rounds = Self::new();
        rounds.writes = writes;
        rounds.written -= SETTLED;
        rounds
    }

    fn look(&mut self, writes: u64, now: Instant) {
        if writes != self.writes {
            self.writes = writes;
            self.written = now;
            self.level = false;
        }
    }

    /// Whether to send a `SYNC` now. When so, it counts as sent.
    pub fn due(&mut self, writes: u64, now: Instant) -> bool {
        self.look(writes, now);
        let due = !self.level || self.asked.is_none_or(|asked| now - asked >= SAFETY);
        if due {
            self.asked = Some(now);
        }
        due
    }

    /// The peer answered a `SYNC`. `level`: it has nothing to send, to ask or
    /// to remove.
    pub fn answered(&mut self, level: bool, writes: u64, now: Instant) {
        self.look(writes, now);
        self.level = level && now - self.written >= SETTLED;
    }

    /// The peer still lacks something, such as the bytes of a file.
    pub fn peer_lacks(&mut self) {
        self.level = false;
    }

    /// The peer sent a `SYNC`: something changed there. What it can only give
    /// as an answer has to be asked for, once, as two sides that wake each other
    /// at every `SYNC` would never be quiet.
    pub fn peer_asked(&mut self, now: Instant) {
        if self.asked.is_some_and(|asked| now - asked >= SETTLED) {
            self.level = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Asks every two seconds from `from` to `to`, and is told "level" each time.
    /// Returns when it asked.
    fn ticks(rounds: &mut Rounds, start: Instant, from: u64, to: u64, writes: u64) -> Vec<u64> {
        let mut asked = vec![];
        for second in (from..to).step_by(2) {
            let now = start + Duration::from_secs(second);
            if rounds.due(writes, now) {
                asked.push(second);
                rounds.answered(true, writes, now);
            }
        }
        asked
    }

    #[test]
    fn a_level_link_goes_quiet_and_wakes_on_a_write() {
        let mut rounds = Rounds::new();
        let start = rounds.written;
        assert_eq!(
            ticks(&mut rounds, start, 0, 80, 0),
            [0, 2, 4, 6, 8, 10, 40, 70]
        );
        assert_eq!(
            ticks(&mut rounds, start, 80, 100, 1),
            [80, 82, 84, 86, 88, 90]
        );
    }

    #[test]
    fn an_answer_to_an_earlier_round_does_not_make_it_quiet() {
        let mut rounds = Rounds::new();
        let at = |start: Instant, seconds| start + Duration::from_secs(seconds);
        let start = rounds.written;
        assert!(rounds.due(1, at(start, 20)));
        assert!(rounds.due(2, at(start, 22)));
        // About the first one, which did not have the second write.
        rounds.answered(true, 2, at(start, 23));
        assert!(rounds.due(2, at(start, 24)));
    }

    #[test]
    fn something_to_exchange_keeps_it_asking() {
        let mut rounds = Rounds::new();
        let start = rounds.written;
        ticks(&mut rounds, start, 0, 20, 0);
        let now = start + Duration::from_secs(20);
        assert!(!rounds.due(0, now));
        rounds.peer_lacks();
        assert!(rounds.due(0, now));
        rounds.answered(false, 0, now);
        assert!(rounds.due(0, now));
    }

    /// Two sides, of which one has something to tell, end up quiet again.
    #[test]
    fn a_peer_that_asks_is_asked_back_once() {
        let (mut a, mut b) = (Rounds::new(), Rounds::new());
        let start = a.written.max(b.written);
        ticks(&mut a, start, 0, 20, 0);
        ticks(&mut b, start, 0, 20, 0);
        let (mut by_a, mut by_b) = (0, 0);
        for second in (20..50).step_by(2) {
            let now = start + Duration::from_secs(second);
            if a.due(1, now) {
                by_a += 1;
                b.peer_asked(now);
                a.answered(true, 1, now);
            }
            if b.due(0, now) {
                by_b += 1;
                a.peer_asked(now);
                b.answered(true, 0, now);
            }
        }
        assert_eq!((by_a, by_b), (6, 2));
    }
}

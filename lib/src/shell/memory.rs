//! How much memory the thread of a script holds.
//!
//! The limits of the shell bound every value by itself: a buffer, a
//! variable, a value in `jq`. They do not bound how many such values are
//! alive at once: `jq` can keep one in every variable of a recursion, or
//! collect thousands that are each within their limit. Counting them in the
//! interpreter would mean knowing what every library call allocates.
//! Measuring is simpler and misses nothing: [`Counted`] wraps the allocator
//! of the program and keeps, per thread, what the thread allocated and did
//! not free. A script runs on a thread of its own, so that is what the
//! script holds, and the shell stops a script that holds more than
//! [`MAX_HELD_BYTES`] where it reads its clock.
//!
//! A program that runs scripts for others installs it:
//!
//! ```ignore
//! #[global_allocator]
//! static ALLOCATOR: atomic_lib::shell::Counted<std::alloc::System> =
//!     atomic_lib::shell::Counted(std::alloc::System);
//! ```
//!
//! Without it nothing is counted and this limit does not apply ([`counted`]
//! says which); the other limits still do.
// The one place in the shell that has to be unsafe: an allocator is.
#![allow(unsafe_code)]

use std::{
    alloc::{GlobalAlloc, Layout},
    cell::Cell,
};

/// The most one script may hold, on its own thread, and a `jq` program on
/// its thread. The largest value in `jq` is 16 MiB, and turning one into
/// text and back holds several at once (134 MiB measured).
pub const MAX_HELD_BYTES: usize = 256 << 20;

thread_local! {
    /// Bytes this thread allocated and did not free. No destructor and no
    /// lazy start, so the allocator itself can use it.
    static HELD: Cell<isize> = const { Cell::new(0) };
}

fn change(by: isize) {
    // Not there while a thread is being torn down: nothing to count for.
    let _ = HELD.try_with(|held| held.set(held.get().saturating_add(by)));
}

fn size(bytes: usize) -> isize {
    isize::try_from(bytes).unwrap_or(isize::MAX)
}

/// An allocator that counts, per thread, what is held.
pub struct Counted<A>(pub A);

// SAFETY: every call goes to the wrapped allocator unchanged; the counting
// around it touches one thread-local number and allocates nothing.
unsafe impl<A: GlobalAlloc> GlobalAlloc for Counted<A> {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let block = self.0.alloc(layout);
        if !block.is_null() {
            change(size(layout.size()));
        }
        block
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let block = self.0.alloc_zeroed(layout);
        if !block.is_null() {
            change(size(layout.size()));
        }
        block
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        self.0.dealloc(block, layout);
        change(size(layout.size()).saturating_neg());
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let moved = self.0.realloc(block, layout, new_size);
        if !moved.is_null() {
            change(size(new_size).saturating_sub(size(layout.size())));
        }
        moved
    }
}

/// Bytes the calling thread holds, as far as [`Counted`] saw them.
pub fn held() -> isize {
    HELD.try_with(Cell::get).unwrap_or(0)
}

/// Whether the program counts its allocations, so that the memory limit of
/// a script applies.
pub fn counted() -> bool {
    let before = held();
    // Through `black_box`, or the compiler drops the allocation.
    let probe = std::hint::black_box(Vec::<u8>::with_capacity(64));
    let after = held();
    drop(std::hint::black_box(probe));
    after != before
}

/// What a thread held when a script started on it.
pub(crate) struct Meter(isize);

impl Meter {
    pub(crate) fn start() -> Self {
        Self(held())
    }

    /// Whether the thread holds more than a script may, above what it held
    /// when the script started.
    pub(crate) fn over(&self) -> bool {
        held().saturating_sub(self.0) > size(MAX_HELD_BYTES)
    }
}

//! What the page is told when the database fails: a panic's message reaches
//! the host's callback, and a file that is open elsewhere counts as blocked
//! storage.
//!
//! A panic aborts the module, so the hook itself cannot run in a test that
//! has to finish; this proves the half that crosses into JS.
//!
//! Run with `wasm-pack test --node --test panic`.

#![cfg(target_arch = "wasm32")]

use atomic_lib::db::opfs_backend::{file_in_use_message, is_storage_blocked_error};
use atomic_wasm::{report_panic, PANIC_CALLBACK};
use wasm_bindgen::JsValue;
use wasm_bindgen_test::*;

wasm_bindgen_test_configure!(run_in_node_experimental);

#[wasm_bindgen_test]
fn a_panic_message_is_handed_to_the_host_callback() {
    let global = js_sys::global();
    let record = js_sys::Function::new_with_args("message", "globalThis.__seenPanic = message;");
    js_sys::Reflect::set(&global, &JsValue::from_str(PANIC_CALLBACK), &record).unwrap();

    report_panic("panicked at lib/src/x.rs:1:2:\nboom");

    let seen = js_sys::Reflect::get(&global, &JsValue::from_str("__seenPanic")).unwrap();
    assert_eq!(
        seen.as_string().as_deref(),
        Some("panicked at lib/src/x.rs:1:2:\nboom")
    );
}

#[wasm_bindgen_test]
fn no_callback_is_not_an_error() {
    let global = js_sys::global();
    js_sys::Reflect::delete_property(&global, &JsValue::from_str(PANIC_CALLBACK)).unwrap();
    report_panic("nobody listens");
}

/// WebKit reports a file with another open handle as `InvalidStateError`, which
/// is also its name for faults that say nothing about storage being withheld.
#[wasm_bindgen_test]
fn invalid_state_error_counts_only_for_a_file_that_is_open_elsewhere() {
    let refusal = "JsValue(InvalidStateError: The object is in an invalid state.)";
    let in_use = file_in_use_message("InvalidStateError", refusal).unwrap();
    // What `RedbStore::new_opfs` makes of it, for a plain and an encrypted file.
    assert!(is_storage_blocked_error(&format!(
        "Failed to open OPFS backend: {:?}",
        JsValue::from_str(&in_use)
    )));
    // The page words its message by this name.
    assert!(in_use.contains("InvalidStateError"));

    assert!(file_in_use_message("NotFoundError", "x").is_none());
    assert!(!is_storage_blocked_error(&format!(
        "Failed to open encrypted OPFS backend: OPFS read: {refusal}"
    )));
}

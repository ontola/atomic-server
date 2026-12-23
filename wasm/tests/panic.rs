//! A panic's message reaches the host's callback.
//!
//! A panic aborts the module, so the hook itself cannot run in a test that
//! has to finish; this proves the half that crosses into JS.
//!
//! Run with `wasm-pack test --node --test panic`.

#![cfg(target_arch = "wasm32")]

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

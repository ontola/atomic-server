# IAP integration browser repair

Atomic Server #2729, based on `849e6343c5cc276a00decdf0720c794f8773c9ad`.
Local branch `codex/iap-integration-20261130-repair` in
`~/Codex/2026-11-30/new-chat-6/work/atomic-server`.

- [x] Pin the failed public candidate and review the retained browser reports.
- [x] Keep Syncables setup visibility off the authoritative lookup path and
  preserve valid linked legacy bindings.
- [x] Anchor localized-text fixture edits and assertions to the same saved row.
- [x] Reproduce the schema save that delays the chooser and preserve the existing
  authorization and migration checks while removing initial blocking work.
- [x] Reproduce and repair the empty table after late authentication. Verify
  the three fixture rows are indexed before hard navigation.
- [x] Record focused reproduction and regression coverage.
- [ ] Run the browser journeys locally.
- [ ] Publish the candidate and validate it on full public CI.
- [ ] Verify both base tips and merge the validated public and paired candidates.

The public run had eight persistent browser failures. The completed DigitalOcean
campaign has been cleaned up. Separate full CI for the paired SaaS change has
been waived. Keep PRs #2621 and #2522 outside this integration.

The managed local session rejects TCP listeners. Validate the inspector,
offline search, localized text, filter review and Syncables chooser against
a matching native build before another DigitalOcean run.

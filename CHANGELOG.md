# Changelog

## 0.10.0

- `phq recaps engagement <contract>`: summary numbers and a per-viewer table of who opened the recap links (`--json` for the full report).
- `phq recaps settings <contract>` shows the saved recap settings; `phq recaps settings set <contract>` changes the message, cover photo,
  signer, up to 3 `--stat "Label=Value"`, `--exclude`/`--include` line items, brand colour and accent, and prints the API's validation errors.
- `phq recaps photo <contract> <line_item> <photo>`: `--position`, `--hide`/`--show`, `--caption`/`--no-caption` for a tagged photo.
- `phq recaps shares create` takes `--email-gate`/`--no-email-gate` (default on); `shares list` shows `email_gate`, `views_count`,
  `viewers_count` and `last_viewed_at`.
- Added `npm test` (Node's built-in test runner; no new dependencies).

## 0.9.0

Earlier releases: see the git history.

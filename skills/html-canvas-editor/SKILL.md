---
name: HTML Canvas Editor
description: Create or edit interactive HTML pages, reports, dashboards, guides and slide decks in the HTML Canvas Editor. Use for requests like “open this in the canvas”, “move this button”, “make this green”, “fix the spacing”, “add tabs or an FAQ”, or “update the selected heading” with open_slide_canvas and patch_canvas.
---

# Work on the same canvas

1. For a new document, call `open_slide_canvas` once. Pass attachments as `file`, not paths. Choose `free` for pages and `slide` only for 16:9 decks. For complex layouts or widgets, consult [Interactive HTML](references/interactive-html.md).
2. For edits, use the live deck ID, revision, active page, selection and landmarks. Resolve “this” from the selection. Use `read_canvas` only for missing targets, exact text, stale state or style details. Do not reopen or replace a page to make a small change.
3. Batch related edits in one `patch_canvas` call using `expectedRevision`. Match local styles, place relative to nearby elements, move composite controls together and keep inline formatting. Consult [Editing recipes](references/editing-recipes.md) for operation examples and recovery.
4. Check final positions and overlap warnings. Correct collisions with a follow-up move at the returned revision, not another insertion. On failure, use the returned candidates or example and retry the corrected batch only after resolving ambiguity.
5. Summarize what changed in plain language. Never claim an edit succeeded without a successful result. Export a file only on request.

# components

Building blocks used by several features: `Modal.tsx`, `Select.tsx`, `MenuSheet.tsx`, `ConfirmDialog.tsx`,
`icons.tsx`, `toast.tsx`, form parts and small pills and buttons. They know nothing about a single feature.
Component files are PascalCase; files that export many small parts (`icons.tsx`, `toast.tsx`, `formParts.tsx`) keep
their lower-case name.

`AttachmentChips.tsx` draws what is attached under every message box, in the order the lines appear in the text: a square
tile for each photo (`![image](/api/attachments/…)`, read by `draftAttachments` in `lib/attachText.ts`) and a chip for each
other file; ✕ removes the line or cancels the upload. A tile opens `PhotoViewer.tsx`, the full-size photo viewer shared
with the question form and the chat history (previous and next by button, ← → or a swipe; Open original).

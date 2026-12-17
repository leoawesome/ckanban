# desk

The shared parts of "someone sits behind a desk": faces with a state, the desk's edge (the progress line), the strip on
top of a ticket, rows and small pieces, and the close-up desk. They only draw what they are given: no fetching, no
rules about who may do what, and every word on screen comes from the caller. Styles are at the end of
`web/src/app/styles.css` (`.dk-*`), the look in `design-system/kanban/MASTER.md` section 9 "The desk".

Start with a `DeskMate` (`desk.ts`): `deskMate(handle, { ai, name, saved })` makes one from a handle, the AI it runs on,
its plain name (nameplate only) and the saved looks (`useSavedAvatars()` from `../avatar/AvatarFace`).

```tsx
const saved = useSavedAvatars();
const mate = deskMate("reviewer", { ai: "codex", saved });
<DeskStrip ticketId={ticket.id} mate={mate} state="working" title="@reviewer is working" sub="Step 3 of 7, 12 min" edge={{ steps: 7, done: 2 }} onOpen={openDesk} />
```

States (`DeskState`): `plain`, `working`, `resting` (carries on by itself), `needs` (waits for the user's answer),
`choose` (rests, and the user must pick who carries on), `meeting`, `done`. Only `needs` and `choose` are amber.

| Part | File | Props (`?` optional) | Use it for |
|---|---|---|---|
| `DeskFace` | `DeskFace.tsx` | `mate`, `state?`, `size?` (40), `ai?` (false hides the badge), `still?` | Any teammate's face: the baked 3D animal in the state's mood (`FACE_MOODS`) with one corner mark; `still` shows its still frame. Decorative: put the state in words next to it |
| `EmptySeat` | `DeskFace.tsx` | `size?` (44) | Where nobody sits |
| `FaceStack` | `DeskFace.tsx` | `mates` (each may have `state`), `size?` (24), `max?`, `still?`, `label?` | Several small faces: visitors, a meeting, who uses a thing. `label` when no words say who they are |
| `DeskEdge` | `DeskEdge.tsx` | `steps?`, `done?`, `kind?` (`working`, `waiting`, `resting`, `needs`, `idle`), `size?` (`full`, `thin`, `mini`), `still?` | Progress. `thin` on a board card, `mini` (72px) in a row. No steps: plain wood |
| `DeskStrip` | `DeskStrip.tsx` | `ticketId`, `scene?`, `eventId?`, `seated?`, `reviewing?`, `mate` (null: empty seat), `state?`, `title`, `sub?`, `edge?`, `visitors?`, `meeting?`, `actions?`, `more?`, `warn?`, `onOpen?` | Top of a ticket, desktop and phone. `more` and `warn` only when the user must act |
| `TeammateRow` | `rows.tsx` | `mate`, `state?`, `does`, `where?`, `quiet?`, `needs?`, `isDefault?`, `selected?`, `onClick?` | The Teammates list |
| `OptionRow` | `rows.tsx` | `mate?`, `state?`, `title?`, `sub?`, `off?` (the reason it can't be picked), `picked?`, `right?`, `onPick?` | Pickers: "Who carries on?", "Call a meeting". Without `picked` a tap does it; with it, a radio mark |
| `RadioGroup` | `rows.tsx` | `label`, `className?`, `children` | Round `OptionRow`s that have `picked`: one Tab stop, arrow keys |
| `FaceRow` | `rows.tsx` | `label`, `mates` (each may have `state`), `picked?`, `onPick(handle)`, `more?` (`{ label, onClick }`) | Above the message box, "Who starts at the desk". Its own radio group |
| `Bench`, `BenchSeat` | `rows.tsx` | `label`, `children`; `mate` (null: free seat), `state?`, `title?`, `note?`, `onClick?` | The "At this desk" sheet: who was here or visited |
| `CloseUpDesk` | `CloseUpDesk.tsx` | `mate` (null: empty), `state?`, `height?` (240, or a length such as "100%"), `plate?`, `away?`, `flat?`, `children?` | Setup, a teammate's page, an empty desk |

Used by: the ticket's bar and sheets (`features/ticket`), the message box and the meeting's answer (`features/chat`,
`features/huddle`), board cards (`features/board/CardDeskLine.tsx`).

Rules worth knowing:
- Small faces are 3D everywhere (Leo, 17 Dec 2026), from baked pictures only, never a live canvas per face. The flat
  animal (posed from 48px) is the fallback until the picture is there and where 3D can't run. The AI badge stays flat.
- Board cards: `MiniDesk small`, words, and `DeskEdge size="thin" still`. Never visitors.
- A face on a coloured surface needs `--av-ai-ring` set to that colour (the ring round the mark and the badge).
- Buttons in `actions` and `more` are plain `.btn`; the strip makes them 44px on a phone. "Call a meeting" is icon only
  on a phone: give it an `aria-label` and `DoorIcon` (`components/icons.tsx`).
- `CloseUpDesk` draws in 3D by itself, only the newest one on the page (`liveTurn.ts`). It is flat while resting,
  under reduced motion, where 3D can't run, and until the first 3D picture is there. The 3D picture is at most 512
  device px (`MAX_RENDER` in `../avatar/three/avatar3d.ts`), measured on 17 Dec 2026: 1024 looks the same up to a
  desk 420px tall and takes 1.5 to 2.3 times as long on the GPU.
- `poses.ts` is the artwork, `desk.ts` the types, words and pure rules.


`MiniDesk` takes `ticketId`, `mate` (from `deskMate` with the saved looks), `state`, and optional `small`, `still`, `scene`, `eventId`.
Keep accessible names, progress and controls outside the decorative frame. Use EmptySeat for an unoccupied desk.
Working types, meeting waits, resting and choose breathe in sleep, other states sit quietly. Small ignores scenes and events.
Open scenes take `{kind: "visit", visitor}`, `{kind: "review", specialists}` (first two in the bubble), or `{kind: "note"}`.
Supply actual DeskMates. Include all names in accompanying text. Rest takes priority.
For an arrival, review, delivery, doze or wake into work, set a fresh eventId with the corresponding scene or state.
Keep it stable across renders. Omit on load and reconnect. No eventId shows the settled scene, still also freezes loops.
Card visibility comes from cardMotion, open visibility from IntersectionObserver. MiniDesk shares one tab listener.

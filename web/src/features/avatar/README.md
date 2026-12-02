# avatar

The avatars of Claude, the user and every teammate: a 3D animal on a coloured tile, with eyes, motion and a ring that show the mood. The flat animal shows while a 3D loop is being made and wherever 3D can't run.
- `avatarLook.ts`: the animal and tile lists, the default look of each bot (and the stable one worked out from an unknown teammate's name), the clean rule for saved choices (the server keeps the same lists and rule) and Claude's name.
- `animals.ts`: the artwork: the 12 animals, their mood eyes and the tile colours (fixed SVG markup). Their colours follow the 3D ones (`three/animals3d.ts`), so a face doesn't change colour when its 3D loop arrives.
- `AvatarFrame.tsx`: the parts round the animal: the tile gradient under it and the mood ring and corner badge over it, also as whole layers for a drawing that renders the animal another way.
- `AvatarFace.tsx`: draws one avatar at any size, and keeps the saved choices for the page (a pick shows at once; a failed save puts the old one back). Small faces play the baked loop of their mood (an image strip moved by a CSS transform with `steps()`, so the browser plays it off the main thread; no canvas per face); `live` faces (the editor's preview, the chat's working row) draw the 3D animal live; otherwise the flat animal.
- `face3d.ts`: the 3D pictures for the page: loads `three/avatar3d.ts` with `import()` on first use, keeps baked loops in memory and in IndexedDB across reloads (keyed by `three/version.ts`, so new artwork bakes again; IndexedDB because Cache Storage is missing on plain-http addresses; the 400 most recently used are kept, a kept one is decoded only when a face first asks for it, and one that can't be read is deleted and baked again), and switches every face to flat when 3D can't run. `face3dPlan.ts`: its pure rules (picture size per face, flat or 3D, cache keys, the strip's CSS). A 3D face takes its size from `--av`, so a slot that sizes its avatar with CSS (the phone chat turn) still wins.
- `three/`: the 3D engine and artwork (its own README).
- Motion only where someone can see it: loops pause through `data-still` (board `cardMotion.ts`, chat `stillOffscreen.ts`) and stop with reduce motion (the strip rests on its still frame); hidden tabs draw no frames. Live views stop drawing off screen, in hidden tabs and under reduce motion.
- `AvatarEditor.tsx`, `avatarEditorText.ts`: the editor (bots list, preview, name, animal, tile colour, reset) and its helpers.
- `avatarMood.ts`: which mood a screen shows; `avatar.ts`: the letter avatars of boards.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

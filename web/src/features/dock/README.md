# dock

The desktop dock (`Dock.tsx`): a frosted bar at the bottom centre with Board (and its red Need-me count), Schedules, Team, Memory, Board settings, then New ticket in lime. Phones don't show it: they use the labelled bottom bar (`app/PhoneNav.tsx`). Styles use the `.dock-` prefix (desk styles use `.dk-`); tokens are `--dock-*`, `--lime` and `--badge` in `app/styles.css` (MASTER.md "Orca bento shell"). The board uses `--dock-room` as scrollable bottom padding. Hover or focus explains each count.

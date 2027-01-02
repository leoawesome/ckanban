# ship

The shipping moment: a card on the board shown that reaches Done gets a "Shipped" stamp, a small burst and flies into Done (the count bumps once, a toast says "Shipped: <title>"); a feature (a main ticket with tasks or a written status) gets "Landed" and the "Feature landed" banner.

- `shipEvents.ts`: pure, no DOM. `shipChanges` decides what shipped or landed between two updates (first load, reconnect and unseen tickets never count; the user's own moves do), `shipPlan` what one moment shows (one toast, at most one banner), `doneWords` the words ("Shipped", or "Moved to Done" and a "Done" stamp for stopped, blocked, failed, unanswered or usage-limited work, including a task needing attention before the move), `landedLine` the banner's "N tasks · N days". The board listens with `onShip(fn)`: `{ board, shipped, landed, moved, live }`, where `live` false means the moments were gathered while the tab was hidden.
- `useShipEvents.ts`: App's hook that feeds `onShip` from the board's tickets; holds moments while the tab is hidden and plays them as one when it shows.
- `shipFx.ts`: the board's DOM side. A card about to reach Done is marked (`markLeaving`, from App's live updates and `useCardMoves`) and copied as it unmounts (`snapLeaving`, Board.tsx), so its copy can play the stamp and flight.
- `ShipMoment.tsx`: plays each moment on the board, the toast and the banner.

# Test looks

Looks for tests and screenshots (contracts/looks.md), kept out of the app's built-in list. Copy a folder into
`<data>/looks/` of a throwaway board to try it.

- `sample/`: a tiny look written only against the kit: column counts, the features with their tasks and Claude's
  faces, what needs you, and the last event. Tapping a task opens its ticket; the needs-you button opens the Inbox.
- `probe/`: tries every way out of the frame (fetch, images, sockets, beacons, prerender links, forms, frames, workers, WebRTC,
  storage, the board's page, navigation) against `http://127.0.0.1:8899/` and the board's API, and lists what
  happened. Run a request logger on that port to see that nothing arrives. It never says "ready", so after 5 seconds
  the board comes back with its note.

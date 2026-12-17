# hooks

React `use*` hooks shared by more than one feature (`usePhone`, `useNow`, `usePersistentState`, `useDiscardAsk`, ...), plus `shrinkStep.ts`, the pure step logic behind `useShrinkHeader`.
`useTeammates` is the board's list of teammates, kept fresh by the board's events; `useProviders` the AIs on this Mac (`unpickedAi`: the one a ticket runs on when nobody picked).
A hook only one feature uses lives in that feature's folder.

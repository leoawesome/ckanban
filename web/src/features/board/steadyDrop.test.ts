import { expect, test } from "bun:test";
import { SteadyDrop } from "./steadyDrop";

const done = { id: "mini:done", tile: "done" };
const busy = { id: "col:in_progress", tile: "in_progress" };
const backlog = { id: "mini:backlog", tile: "backlog" };

// The pass 13 bug: the finger rests on Done, the board scrolls, In Progress slides under the finger.
test("a tile that scrolled under a still finger doesn't take the drop", () => {
  const s = new SteadyDrop();
  s.move({ x: 66, y: 691 });
  s.move({ x: 318, y: 249 });
  s.over(done);
  s.scroll();
  s.scroll();
  s.over(busy);
  s.move({ x: 319, y: 251 }); // a resting finger trembles a little
  expect(s.drop(busy)).toEqual(done);
});

test("nothing under a still finger after a scroll keeps the tile too", () => {
  const s = new SteadyDrop();
  s.move({ x: 318, y: 249 });
  s.over(done);
  s.scroll();
  expect(s.drop(null)).toEqual(done);
});

test("moving the finger to another tile moves the drop", () => {
  const s = new SteadyDrop();
  s.move({ x: 318, y: 249 });
  s.over(done);
  s.move({ x: 190, y: 249 });
  s.over(backlog);
  expect(s.drop(backlog)).toEqual(backlog);
});

test("after a scroll, moving the finger takes what is under it now", () => {
  const s = new SteadyDrop();
  s.move({ x: 318, y: 249 });
  s.over(done);
  s.scroll();
  s.over(busy);
  s.move({ x: 318, y: 280 });
  expect(s.drop(busy)).toEqual(busy);
});

test("a finger that wandered inside its tile before the scroll still keeps it", () => {
  const s = new SteadyDrop();
  s.move({ x: 300, y: 240 });
  s.over(done);
  s.move({ x: 340, y: 260 });
  s.scroll();
  s.over(busy);
  expect(s.drop(busy)).toEqual(done);
});

test("cards scrolling under the finger inside one tile follow the scroll", () => {
  const a = { id: "t1", tile: "in_progress" };
  const b = { id: "t2", tile: "in_progress" };
  const s = new SteadyDrop();
  s.move({ x: 200, y: 700 });
  s.over(a);
  s.scroll();
  s.over(b);
  expect(s.drop(b)).toEqual(b);
});

test("keyboard drags (no pointer) drop where the card is", () => {
  const s = new SteadyDrop();
  s.over(done);
  s.scroll();
  s.over(busy);
  expect(s.drop(busy)).toEqual(busy);
});

test("the tile the pointer moved onto takes the drop, though the board scrolled before the drag reported it", () => {
  // The board still scrolls its last pixels as the pointer comes to rest on Done; Need me was under it until then.
  const s = new SteadyDrop();
  s.move({ x: 100, y: 180 }, "review");
  s.over({ tile: "review" });
  s.scroll();
  s.move({ x: 100, y: 250 }, "done");
  s.scroll();
  s.over({ tile: "done" });
  expect(s.drop({ tile: "done" })?.tile).toBe("done");
});

test("a tile that slides under the pointer after its last move still doesn't take the drop", () => {
  const s = new SteadyDrop();
  s.move({ x: 100, y: 180 }, "done");
  s.over({ tile: "done" });
  s.scroll();
  // A trembling finger is not a move, whatever lies under it by now.
  s.move({ x: 103, y: 182 }, "in_progress");
  s.over({ tile: "in_progress" });
  expect(s.drop({ tile: "in_progress" })?.tile).toBe("done");
});

test("a finger that itself moved onto nothing lets go of the tile, though the board scrolls on", () => {
  // A phone: up over In Progress onto the top bar, while the board keeps scrolling near its edge.
  const s = new SteadyDrop();
  s.move({ x: 200, y: 120 }, "in_progress");
  s.over(busy);
  s.scroll();
  s.move({ x: 200, y: 30 }, null);
  s.scroll();
  s.over(null);
  expect(s.drop(null)).toBeNull();
});

test("a tile that slides under a finger resting on nothing doesn't take the drop", () => {
  const s = new SteadyDrop();
  s.move({ x: 200, y: 120 }, "in_progress");
  s.over(busy);
  s.move({ x: 200, y: 400 }, null);
  s.over(null);
  s.scroll();
  s.over(done);
  expect(s.drop(done)).toBeNull();
});

test("a still finger keeps its tile when the board scrolls nothing under it", () => {
  const s = new SteadyDrop();
  s.move({ x: 318, y: 249 }, "done");
  s.over(done);
  s.scroll();
  s.move({ x: 320, y: 250 }, null); // trembling, over a gap by now
  s.over(null);
  expect(s.drop(null)).toEqual(done);
});

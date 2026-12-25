export type Spot = { x: number; y: number };
/** A drop spot: the tile it belongs to, plus whatever the caller keeps with it (null: nothing under the pointer). */
export type Aim = { tile: string | null } | null;

/** How far a finger must move to count as moving: a resting finger trembles a few pixels. */
export const STILL_PX = 10;

/**
 * Keeps a drag's target on the tile the user aimed at. While a card is dragged the board can scroll under a still
 * finger (edge auto-scroll), sliding another tile under it: that tile must not take the drop (a Done drop became a
 * queued run). A change of tile counts only once the finger itself moves, also a move onto nothing (the top bar, empty
 * space): then the drop goes nowhere. Cards inside one tile follow the scroll, and keyboard drags (no pointer) are left
 * alone.
 */
export class SteadyDrop<A extends Aim = Aim> {
  /** The target the drop goes to. */
  private held: A | null = null;
  /** What is under the pointer now. */
  private current: A | null = null;
  private pointer: Spot | null = null;
  /** Where the finger was when the board first scrolled under it; null once it moved on. */
  private scrolledAt: Spot | null = null;
  /**
   * The tile under the finger when it last moved (null: on nothing, undefined: not known): it takes the drop even when
   * the board scrolls before `over` tells.
   */
  private movedOnto: string | null | undefined;

  /** The finger moved to `p`, onto `tile` (null: on nothing; left out: not known). */
  move(p: Spot, tile?: string | null) {
    this.pointer = p;
    const moved = !this.scrolledAt || Math.hypot(p.x - this.scrolledAt.x, p.y - this.scrolledAt.y) >= STILL_PX;
    if (moved) this.movedOnto = tile;
    if (this.scrolledAt && moved) {
      // The finger moved: what is under it now is what it aims at.
      this.scrolledAt = null;
      this.held = this.current;
    }
  }

  /** The pointer's last spot on screen (null in a keyboard drag). */
  get at(): Spot | null {
    return this.pointer;
  }

  /** Where the drop would go now. */
  get aim(): A | null {
    return this.held;
  }

  scroll() {
    if (this.pointer) this.scrolledAt ??= this.pointer;
  }

  over(aim: A | null) {
    this.current = aim;
    const tile = aim?.tile ?? null;
    // Held by a tile, or by nothing the finger itself moved onto.
    const holds = this.held || this.movedOnto === null;
    const slid = this.scrolledAt && holds && tile !== (this.held?.tile ?? null) && tile !== this.movedOnto;
    if (!slid) this.held = aim;
  }

  /** The target for the drop, given what dnd-kit reports under the pointer at release. */
  drop(aim: A | null): A | null {
    this.over(aim);
    return this.held;
  }
}

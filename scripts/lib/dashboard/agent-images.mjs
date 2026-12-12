import { randomInt } from "node:crypto";

/**
 * Draw each two-cell Rex logo in the cell the table leaves blank for it. Only the
 * screen writer emits Kitty commands. Canvas lines stay plain styled text.
 * @param {ReadonlyMap<string, string>} icons validated base64 PNGs, read on every paint
 */
export function agentImages(icons) {
  const first = randomInt(1, 0x7fffffff);
  /** @type {Map<string, number>} */
  const ids = new Map();
  let previous = "";
  const command = (/** @type {string} */ args) => `\x1b_Gq=2,${args}\x1b\\`;
  const erase = (/** @type {string} */ mode) =>
    Array.from(ids.values(), id => command(`a=d,d=${mode},i=${id}`)).join("");

  return {
    clear() {
      const out = erase("I");
      ids.clear();
      previous = "";
      return out;
    },
    /**
     * @param {Array<{ iconX?: number, y: number, value?: any }>} hits
     * @param {Array<{ kind?: string | null }>} rows
     * @param {Set<number>} dirty lines erased by the screen writer
     */
    paint(hits, rows, dirty) {
      let transmit = "";
      let placements = "";
      let erased = false;
      for (const { iconX, y, value } of hits) {
        if (iconX === undefined) continue;
        const kind = rows[value]?.kind;
        if (!kind) continue;
        const png = icons.get(kind);
        if (!png) continue;
        let id = ids.get(kind);
        if (id === undefined) {
          id = first + ids.size;
          ids.set(kind, id);
          transmit += command(`a=t,f=100,i=${id};${png}`);
        }
        erased ||= dirty.has(y);
        placements += `\x1b[${y + 1};${iconX + 1}H` + command(`a=p,i=${id},p=${y + 1},c=2,r=1,C=1,z=1`);
      }
      if (!erased && placements === previous) return "";
      const remove = previous ? erase("i") : "";
      previous = placements;
      return remove + transmit + placements;
    },
  };
}

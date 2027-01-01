/** A small mp4 with one track of this kind ("vide" or "soun") and `data` bytes in it. */
export function mp4(kind: string, data = 50): Buffer {
  const part = (name: string, body: Buffer) => { const head = Buffer.alloc(8); head.writeUInt32BE(body.length + 8); head.write(name, 4, "latin1"); return Buffer.concat([head, body]); };
  const track = part("trak", part("mdia", part("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from(kind), Buffer.alloc(12)]))));
  return Buffer.concat([part("ftyp", Buffer.from("isom\0\0\x02\0", "latin1")), part("mdat", Buffer.alloc(data, 7)), part("moov", track)]);
}

// Packs text files into a .zip without any library.
var DMT_zip = (() => {
  const enc = new TextEncoder();
  const table = Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
  });
  const crc32 = bytes => {
    let c = -1;
    for (const b of bytes) c = table[(c ^ b) & 255] ^ (c >>> 8);
    return ~c >>> 0;
  };
  const deflate = async bytes => new Uint8Array(await new Response(
    new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  const le = (...pairs) => {
    const out = [];
    for (const [value, size] of pairs) for (let i = 0; i < size; i++) out.push((value >>> (8 * i)) & 255);
    return new Uint8Array(out);
  };

  async function zip(files) {
    const parts = [], central = [];
    let offset = 0, centralSize = 0;
    for (const [name, text] of files) {
      const nameBytes = enc.encode(name), raw = enc.encode(text), data = await deflate(raw);
      // version, flags, method (8 = deflate), time, date (1980-01-01), crc, sizes, name length, extra length
      const common = [[20, 2], [0, 2], [8, 2], [0, 2], [33, 2], [crc32(raw), 4], [data.length, 4], [raw.length, 4], [nameBytes.length, 2], [0, 2]];
      const local = le([0x04034b50, 4], ...common);
      const entry = le([0x02014b50, 4], [20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]);
      parts.push(local, nameBytes, data);
      central.push(entry, nameBytes);
      offset += local.length + nameBytes.length + data.length;
      centralSize += entry.length + nameBytes.length;
    }
    const end = le([0x06054b50, 4], [0, 2], [0, 2], [files.length, 2], [files.length, 2], [centralSize, 4], [offset, 4], [0, 2]);
    return new Blob([...parts, ...central, end], { type: 'application/zip' });
  }

  return zip;
})();

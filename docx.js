// Builds a .docx (a zip of XML files) without any library.
var DMT_docx = (() => {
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
    return new Blob([...parts, ...central, end],
      { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  }

  // XML 1.0 forbids most control characters, even escaped.
  const esc = s => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const run = (text, props = '') => `<w:r><w:rPr>${props}</w:rPr>` +
    String(text).split('\n').map(line => `<w:t xml:space="preserve">${esc(line)}</w:t>`).join('<w:br/>') + '</w:r>';
  const para = (runs, props = '') => `<w:p><w:pPr>${props}</w:pPr>${runs}</w:p>`;
  const link = (text, id) => `<w:hyperlink r:id="${id}">` +
    run(text, '<w:color w:val="3344CC"/><w:sz w:val="18"/><w:u w:val="single"/>') + '</w:hyperlink>';

  // entries: [{ time, place, text, url }]
  return (title, intro, entries) => {
    const body = [
      para(run(title, '<w:b/><w:sz w:val="36"/>')),
      para(run(intro, '<w:color w:val="595959"/>'), '<w:spacing w:after="240"/>'),
      ...entries.flatMap((e, i) => [
        para(run(`${e.time}  ${e.place}  `, '<w:color w:val="595959"/><w:sz w:val="18"/>') + link('Open in Discord', `link${i}`),
          '<w:keepNext/><w:spacing w:before="160" w:after="0"/>'),
        para(run(e.text)),
      ]),
    ].join('');
    const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    return zip([
      ['[Content_Types].xml', `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
      ['_rels/.rels', `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
      ['word/document.xml', `${head}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}</w:body></w:document>`],
      ['word/_rels/document.xml.rels', `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map((e, i) =>
        `<Relationship Id="link${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${esc(e.url)}" TargetMode="External"/>`).join('')}</Relationships>`],
    ]);
  };
})();

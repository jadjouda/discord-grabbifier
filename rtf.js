// Builds an .rtf file: TextEdit ignores every link in a .docx, and Word opens both.
var DMT_rtf = (() => {
  const esc = s => String(s).replace(/[\u0000-\u0008\u000b-\u001f]/g, '').replace(/[\\{}]/g, '\\$&')
    .replace(/\t/g, '\\tab ').replace(/\n/g, '\\line ')
    .replace(/[^\u0000-\u007e]/g, c => `\\u${c.charCodeAt(0) << 16 >> 16}?`); // RTF wants signed 16-bit numbers
  const link = (text, url) => `{\\field{\\*\\fldinst{HYPERLINK "${esc(url)}"}}{\\fldrslt{\\cf2\\ul ${esc(text)}}}}`;

  // entries: [{ time, place, text, url, reply: { text, url } }], reply and its url are optional
  return (title, intro, entries) => new Blob([
    '{\\rtf1\\ansi\\uc1\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}{\\colortbl;\\red89\\green89\\blue89;\\red51\\green68\\blue204;}\n',
    `\\pard{\\b\\fs36 ${esc(title)}}\\par\n`,
    `\\pard\\sa240{\\cf1\\fs24 ${esc(intro)}}\\par\n`,
    ...entries.map(e => `\\pard\\keepn\\sb160{\\cf1\\fs18 ${esc(`${e.time}  ${e.place}  `)}${link('Open in Discord', e.url)}}\\par\n` +
      (e.reply ? `\\pard\\keepn\\li360{\\cf1\\fs20 ${esc(`Replying to ${e.reply.text}  `)}${e.reply.url ? link('Open original', e.reply.url) : ''}}\\par\n` : '') +
      `\\pard{\\fs24 ${esc(e.text)}}\\par\n`),
    '}',
  ], { type: 'application/rtf' });
})();

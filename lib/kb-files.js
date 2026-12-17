// Turns an uploaded file into knowledge base text, in the side panel.
//   .txt .md .csv .json   read as text
//   .html .htm            the page text, without tags
//   .docx                 unzipped and read here (no library needed)
//   .pdf                  read once by the user's AI provider (see extractPdfText)

const MAX_FILE_BYTES = 20 * 1024 * 1024;
// A small zip can unpack to gigabytes and freeze the panel.
const MAX_UNZIPPED_BYTES = 50 * 1024 * 1024;

export const ACCEPT = '.txt,.md,.markdown,.csv,.json,.html,.htm,.docx,.pdf';

export async function readKnowledgeFile(file, { extractPdf }) {
  const ext = file.name.split('.').pop().toLowerCase();
  if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} is too big. The limit is 20 MB.`);
  if (ext === 'pdf') return extractPdf(file.name, await toBase64(file));
  if (ext === 'docx') return docxToText(await file.arrayBuffer());
  if (ext === 'doc') throw new Error(`${file.name}: old .doc files are not supported. Save it as .docx or PDF.`);
  const text = await file.text();
  if (ext === 'html' || ext === 'htm') return htmlToText(text);
  return text;
}

async function toBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function htmlToText(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script, style, noscript').forEach((el) => el.remove());
  return (doc.body?.innerText || doc.body?.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_UNZIPPED_BYTES) throw new Error('This .docx file is too big when unpacked.');
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

// A .docx file is a zip. The text is in word/document.xml: <w:p> paragraphs
// holding <w:t> text runs.
export async function docxToText(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('This file is not a valid .docx file.');
  const count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  for (let n = 0; n < count && view.getUint32(offset, true) === 0x02014b50; n += 1) {
    const method = view.getUint16(offset + 10, true);
    const size = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const local = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (name === 'word/document.xml') {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = bytes.subarray(start, start + size);
      const xml = method === 0 ? new TextDecoder().decode(data) : await inflateRaw(data);
      return wordXmlToText(xml);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error('No document text was found in this .docx file.');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (text) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (match, code) => {
    if (code[0] !== '#') return ENTITIES[code] ?? match;
    const point = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });

// <w:t> is text, <w:tab/> a tab, <w:br/> a line break, </w:p> the end of a paragraph.
function wordXmlToText(xml) {
  const lines = [];
  let line = '';
  for (const match of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<\/w:p>/g)) {
    if (match[1] !== undefined) line += decodeXml(match[1]);
    else if (match[0].startsWith('<w:tab')) line += '\t';
    else if (match[0].startsWith('<w:br')) line += '\n';
    else {
      lines.push(line);
      line = '';
    }
  }
  if (line) lines.push(line);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

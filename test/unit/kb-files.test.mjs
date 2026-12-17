import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';

import { docxToText } from '../../lib/kb-files.js';

// Chrome has this; Node only from version 20 on.
let skip = false;
try {
  new DecompressionStream('deflate-raw');
} catch {
  skip = 'this Node cannot unpack deflate-raw';
}

// The parts of a zip that docxToText reads.
function zip(xml) {
  const name = Buffer.from('word/document.xml');
  const data = deflateRawSync(Buffer.from(xml));
  const local = Buffer.alloc(30);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return new Uint8Array(Buffer.concat([local, name, data, central, name, end])).buffer;
}

test('a normal .docx is read, and a broken character code is left as it is', { skip }, async () => {
  assert.equal(await docxToText(zip('<w:p><w:t>Gr&#252;n &amp; blau &#9999999;</w:t></w:p>')), 'Grün & blau &#9999999;');
});

test('a small .docx that unpacks to a huge text is refused', { skip }, async () => {
  await assert.rejects(docxToText(zip('a'.repeat(51 * 1024 * 1024))), /too big when unpacked/);
});

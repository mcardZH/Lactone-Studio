'use strict';

const { StringDecoder } = require('node:string_decoder');

// Keep raw byte accounting and decoded characters independent. A pipe read
// may end in the middle of a UTF-8 character even when the producer is valid.
function readUtf8Chunks(stream, consume) {
  if (!stream) return;
  const decoder = new StringDecoder('utf8');
  stream.on('data', bytes => {
    if (typeof bytes === 'string') {
      consume(bytes, Buffer.byteLength(bytes));
      return;
    }
    consume(decoder.write(bytes), bytes.byteLength);
  });
  stream.once('end', () => {
    const tail = decoder.end();
    if (tail) consume(tail, 0);
  });
}

module.exports = { readUtf8Chunks };

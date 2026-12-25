import * as fc from 'fast-check';

/**
 * fast-check generator of Redis byte strings for the round-trip properties (test-only; never imported by
 * the app). Built from chunks that sit on the text/binary boundary: valid UTF-8 text (any code point),
 * the UTF-8 BOM, and invalid sequences (lone continuation, overlong, surrogate, truncated), plus raw
 * random bytes. Uniform random bytes almost never form these, so the codec's edge cases are built on
 * purpose.
 */
export const redisBytes = fc
	.array(
		fc.oneof(
			fc.string({ unit: 'binary', maxLength: 8 }).map((s) => Buffer.from(s, 'utf8')),
			fc.constantFrom(
				Buffer.from([0xef, 0xbb, 0xbf]),
				Buffer.from([0x80]),
				Buffer.from([0xc0, 0xaf]),
				Buffer.from([0xed, 0xa0, 0x80]),
				Buffer.from([0xe2, 0x82]),
				Buffer.from([0x00])
			),
			fc.uint8Array({ maxLength: 8 }).map((b) => Buffer.from(b))
		),
		{ maxLength: 6 }
	)
	.map((chunks) => Buffer.concat(chunks));

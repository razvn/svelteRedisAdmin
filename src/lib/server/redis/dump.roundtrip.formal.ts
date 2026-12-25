import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as fc from 'fast-check';
import { RESP_TYPES } from 'redis';
import { createConnection, type RedisConnection } from './connection.ts';
import { exportKeys, importDump, importDumpSchema } from './dump.ts';
import { redisBytes } from '#lib/value.arbitraries.ts';

// Formal check (generated inputs) for the promise in dump.ts: restoring the JSON export of a database
// reproduces every exported key byte for byte. Each run writes a generated set of keys into db 0 with raw
// Redis commands, exports them with exportKeys(), sends the dump through JSON and importDumpSchema, imports
// it into db 1 with importDump(), then reads both databases back with raw commands and compares.
// Only `sra_test:dumprt:<pid>:*` keys are touched; nothing is flushed. Covered by the
// verify-dump-roundtrip skill (.claude/skills/verify-dump-roundtrip).

const SRC_DB = 0;
const DST_DB = 1;
const RUNS = 40;
// Fixed by default so a rerun replays the same cases; SRA_FC_SEED=<n> explores other ones.
const SEED = Number(process.env['SRA_FC_SEED'] ?? 20261102);
const PREFIX = `sra_test:dumprt:${process.pid}:`;
const SERVER = {
	host: '127.0.0.1',
	port: Number(process.env['REDIS_TEST_PORT'] ?? 33380),
	db: 0,
	databases: 16,
	separator: ':',
	tls: false,
	auth: undefined,
	username: undefined,
	name: undefined,
	filter: undefined,
	path: undefined
};

const available = await createConnection(SERVER, SRC_DB).then(
	(client) => ({ ok: true as const, client }),
	() => ({ ok: false as const, client: undefined })
);

type Bytes = Buffer;
type Raw = (args: (string | Buffer)[]) => Promise<unknown>;

const hex = (b: Bytes) => b.toString('hex');
const uniqueBy = <T>(arb: fc.Arbitrary<T>, key: (t: T) => string, min: number, max: number) =>
	fc.uniqueArray(arb, { selector: key, minLength: min, maxLength: max });

const ttl = fc.option(fc.integer({ min: 100, max: 100_000 }), { nil: null });
// Redis scores are any double but NaN; the infinities and -0 are drawn explicitly, plain fc.double rarely hits them.
const score = fc.oneof(fc.double({ noNaN: true }), fc.constantFrom(Infinity, -Infinity, -0));
const fieldPairs = fc.array(fc.tuple(redisBytes, redisBytes), { minLength: 1, maxLength: 3 });

// Field names may repeat inside one entry (Redis keeps every pair); `trim` empties the stream while the
// key stays (XTRIM MAXLEN 0), a state Redis allows for streams only.
const streamAny = fc.record({
	entries: fc.array(fieldPairs, { minLength: 1, maxLength: 3 }),
	trim: fc.boolean()
});

/** Generated contents per type, as plain data so a counterexample prints as bytes. */
const dataByType = {
	string: redisBytes,
	hash: uniqueBy(fc.tuple(redisBytes, redisBytes), ([f]) => hex(f), 1, 5),
	list: fc.array(redisBytes, { minLength: 1, maxLength: 6 }),
	set: uniqueBy(redisBytes, hex, 1, 5),
	zset: uniqueBy(fc.tuple(redisBytes, score), ([m]) => hex(m), 1, 5),
	stream: streamAny
} as const;

type GenType = keyof typeof dataByType;
type GenKey = { type: GenType; suffix: Bytes; ttl: number | null; data: unknown };

const keysOf = (type: GenType) =>
	uniqueBy(
		fc.record({
			type: fc.constant(type),
			suffix: redisBytes,
			ttl,
			data: dataByType[type] as fc.Arbitrary<unknown>
		}),
		(k) => hex(k.suffix),
		1,
		4
	);

/** Create one generated key with raw commands (independent of the app's writers). */
async function writeKey(raw: Raw, key: Bytes, k: GenKey) {
	switch (k.type) {
		case 'string':
			await raw(['SET', key, k.data as Bytes]);
			break;
		case 'hash':
			await raw(['HSET', key, ...(k.data as [Bytes, Bytes][]).flat()]);
			break;
		case 'list':
			await raw(['RPUSH', key, ...(k.data as Bytes[])]);
			break;
		case 'set':
			await raw(['SADD', key, ...(k.data as Bytes[])]);
			break;
		case 'zset':
			await raw([
				'ZADD',
				key,
				...(k.data as [Bytes, number][]).flatMap(([m, s]) => [String(s), m])
			]);
			break;
		case 'stream': {
			const { entries, trim } = k.data as { entries: [Bytes, Bytes][][]; trim: boolean };
			for (const pairs of entries) await raw(['XADD', key, '*', ...pairs.flat()]);
			if (trim) await raw(['XTRIM', key, 'MAXLEN', '0']);
			break;
		}
	}
	if (k.ttl !== null) await raw(['EXPIRE', key, String(k.ttl)]);
}

/** Canonical, comparable snapshot of one key read with raw commands (no app code involved). */
async function snapshot(raw: Raw, key: Bytes) {
	const type = String(await raw(['TYPE', key]));
	const pairs = (flat: Bytes[]) => {
		if (!Array.isArray(flat)) throw new Error('Expected a flat reply');
		const out: [string, string][] = [];
		for (let i = 0; i < flat.length; i += 2) out.push([hex(flat[i]), hex(flat[i + 1])]);
		return out;
	};
	let value: unknown;
	switch (type) {
		case 'string':
			value = hex((await raw(['GET', key])) as Bytes);
			break;
		case 'hash':
			value = pairs((await raw(['HGETALL', key])) as Bytes[]).sort();
			break;
		case 'list':
			value = ((await raw(['LRANGE', key, '0', '-1'])) as Bytes[]).map(hex);
			break;
		case 'set':
			value = ((await raw(['SMEMBERS', key])) as Bytes[]).map(hex).sort();
			break;
		case 'zset':
			// RESP3 (node-redis 6) replies [member, score] pairs with the score as a number.
			value = ((await raw(['ZRANGE', key, '0', '-1', 'WITHSCORES'])) as [Bytes, number][]).map(
				([m, s]) => [hex(m), s + 0] // + 0 folds -0 into 0
			);
			break;
		case 'stream':
			value = ((await raw(['XRANGE', key, '-', '+'])) as [Bytes, Bytes[]][]).map(([id, flat]) => [
				String(id),
				pairs(flat)
			]);
			break;
	}
	return { type, value, ttl: Number(await raw(['TTL', key])) };
}

describe.skipIf(!available.ok)('export -> import round-trip (property, integration)', () => {
	let src: RedisConnection;
	let dst: RedisConnection;
	let rawSrc: Raw;
	let rawDst: Raw;

	async function clean() {
		for (const raw of [rawSrc, rawDst]) {
			let cursor = '0';
			do {
				const [next, keys] = (await raw([
					'SCAN',
					cursor,
					'MATCH',
					`${PREFIX}*`,
					'COUNT',
					'500'
				])) as [Bytes, Bytes[]];
				cursor = String(next);
				if (keys.length > 0) await raw(['DEL', ...keys]);
			} while (cursor !== '0');
		}
	}

	beforeAll(async () => {
		src = available.client!;
		dst = await createConnection(SERVER, DST_DB);
		// Bulk replies as Buffers, so binary names and values are compared byte for byte. (sendCommand
		// ignores the withCommandOptions view used by the app; the mapping must be passed per call.)
		// Maps as flat lists: the default (an object) mangles names and makes `pairs()` see nothing.
		const asBuffers = {
			typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer, [RESP_TYPES.MAP]: Array }
		};
		rawSrc = (args) => src.sendCommand(args, asBuffers);
		rawDst = (args) => dst.sendCommand(args, asBuffers);
		await clean();
	});

	afterAll(async () => {
		await clean();
		await src.quit();
		await dst.quit();
	});

	/** P(type): for every generated db state of that type, import(JSON(export(state))) reproduces it. */
	async function roundTrip(keys: GenKey[]) {
		await clean();
		const names = keys.map((k) => Buffer.concat([Buffer.from(PREFIX), k.suffix]));
		for (const [i, k] of keys.entries()) await writeKey(rawSrc, names[i], k);
		const dump = await exportKeys(src, { db: SRC_DB, filter: `${PREFIX}*` });
		const result = await importDump(dst, importDumpSchema.parse(JSON.parse(JSON.stringify(dump))));
		expect(result.errors).toEqual([]);
		for (const name of names) {
			const before = await snapshot(rawSrc, name);
			const after = await snapshot(rawDst, name);
			expect({ key: hex(name), type: after.type, value: after.value }).toEqual({
				key: hex(name),
				type: before.type,
				value: before.value
			});
			if (before.ttl === -1) expect(after.ttl).toBe(-1);
			else expect(Math.abs(after.ttl - before.ttl)).toBeLessThanOrEqual(2);
		}
	}

	for (const type of Object.keys(dataByType) as GenType[]) {
		test(`${type} keys survive export -> import byte for byte`, async () => {
			await fc.assert(
				fc.asyncProperty(keysOf(type), (keys) => roundTrip(keys)),
				{ numRuns: RUNS, seed: SEED }
			);
		});
	}
});

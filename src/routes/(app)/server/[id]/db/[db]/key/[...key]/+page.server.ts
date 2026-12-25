import { error, fail, redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { assertWrite, canWrite } from '#lib/server/auth/access.ts';
import { formatIfJson } from '#lib/value.ts';
import { deleteKeys, expireKey, keyDetails, renameKey } from '#lib/server/redis/keys.ts';
import {
	readKeyValue,
	setString,
	hashSetField,
	hashDeleteField,
	listSetIndex,
	listPush,
	listDeleteIndex,
	setAdd,
	setRemove,
	zSetAdd,
	zSetRemove,
	streamAdd,
	streamDelete
} from '#lib/server/redis/values.ts';
import { buffers } from '#lib/server/redis/type-mapping.ts';
import { serverName } from '#lib/server/config/schema.ts';
import { intParam, keyNameSchema, resolveDb } from '#lib/server/routing.ts';
import { KEY_TYPES } from '#lib/redis-format.ts';
import { dbHref, keyHref } from '#lib/nav/paths.ts';
import type { Actions, PageServerLoad } from './$types';

const MAX_VALUE = 1_000_000;

/** Everything every action needs: validated params plus an open connection. */
async function keyContext(locals: App.Locals, params: { db: string; key?: string }) {
	const t = locals.i18n.t;
	if (!locals.server || locals.serverId === null) error(404, t('Server not found'));
	assertWrite(locals);
	const db = resolveDb(params, locals.server);
	const key = keyNameSchema.safeParse(params.key);
	if (!key.success) error(404, t('Key not found'));
	const client = await locals.redis(db);
	return {
		serverId: locals.serverId,
		db,
		key: key.data,
		keyBuf: Buffer.from(key.data, 'utf8'),
		client
	};
}

/** Form fields as a plain string record (files are ignored). */
async function payload(request: Request): Promise<Record<string, string>> {
	const raw = await request.formData();
	const data: Record<string, string> = {};
	for (const [name, value] of raw.entries()) {
		if (typeof value === 'string') data[name] = value;
	}
	return data;
}

/** The first problem of a rejected form, shown next to it (`return` it: Kit refuses a thrown `fail`). */
function invalid(issues: z.core.$ZodIssue[], t: (msgid: string) => string) {
	return fail(400, { error: t(issues[0]?.message ?? 'Invalid input') });
}

function backToKey(serverId: string, db: number, key: string, offset: number): never {
	redirect(
		303,
		offset > 0 ? `${keyHref(serverId, db, key)}?offset=${offset}` : keyHref(serverId, db, key)
	);
}

const fieldSchema = z.string().min(1, 'Enter a field name').max(5120);
const memberSchema = z.string().min(1, 'Enter a value').max(MAX_VALUE);
const indexSchema = z.coerce.number().int().min(0);
const offsetOf = (data: Record<string, string>) => intParam(data['offset'] ?? null);

export const load: PageServerLoad = async ({ locals, params, url }) => {
	const t = locals.i18n.t;
	if (!locals.server || locals.serverId === null) error(404, t('Server not found'));
	const db = resolveDb(params, locals.server);
	const key = keyNameSchema.safeParse(params.key);
	if (!key.success) error(404, t('Key not found'));

	const client = await locals.redis(db);
	const keyBuf = Buffer.from(key.data, 'utf8');
	if (!(await client.exists(keyBuf))) error(404, t('Key not found'));

	const type = String(await client.type(keyBuf));
	if (!KEY_TYPES.includes(type as (typeof KEY_TYPES)[number])) {
		error(400, t('Unsupported key type: {type}', { type }));
	}

	const [details, value] = await Promise.all([
		keyDetails(client, keyBuf),
		readKeyValue(client, keyBuf, type as (typeof KEY_TYPES)[number], {
			offset: intParam(url.searchParams.get('offset')),
			count: 100
		})
	]);

	return {
		serverId: locals.serverId,
		db,
		label: serverName(locals.server),
		key: key.data,
		type,
		ttl: details.ttl,
		encoding: details.encoding,
		size: details.size,
		offset: intParam(url.searchParams.get('offset')),
		value,
		json:
			value.type === 'string' && value.value.kind === 'text'
				? formatIfJson(value.value.text)
				: null,
		separator: locals.server.separator,
		canWrite: canWrite(locals.session)
	};
};

export const actions: Actions = {
	'save-string': async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const value = z.object({ value: z.string().max(MAX_VALUE) }).safeParse(data);
		if (!value.success) return invalid(value.error.issues, t);
		// SET removes the expiry — read the TTL first and re-apply it.
		const ttl = Number(await buffers(ctx.client).ttl(ctx.keyBuf));
		await setString(
			ctx.client,
			ctx.keyBuf,
			{ kind: 'text', text: value.data.value },
			ttl > 0 ? ttl : 0
		);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	ttl: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		// Empty input (or 0) persists the key.
		const seconds = z
			.object({ seconds: z.coerce.number().int().min(0).max(2_147_483_647).catch(0) })
			.safeParse(data);
		if (!seconds.success) return invalid(seconds.error.issues, t);
		await expireKey(ctx.client, ctx.keyBuf, seconds.data.seconds);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	rename: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const name = z.object({ name: keyNameSchema }).safeParse(data);
		if (!name.success) return invalid(name.error.issues, t);
		const to = Buffer.from(name.data.name, 'utf8');
		if (await ctx.client.exists(to)) {
			return fail(400, { error: t('A key with this name already exists') });
		}
		try {
			await renameKey(ctx.client, ctx.keyBuf, to);
		} catch {
			return fail(400, { error: t('Could not rename the key') });
		}
		redirect(303, keyHref(ctx.serverId, ctx.db, name.data.name));
	},

	delete: async ({ locals, params }) => {
		const ctx = await keyContext(locals, params);
		await deleteKeys(ctx.client, [ctx.keyBuf]);
		redirect(303, dbHref(ctx.serverId, ctx.db));
	},

	hset: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z
			.object({ field: fieldSchema, value: z.string().max(MAX_VALUE) })
			.safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await hashSetField(
			ctx.client,
			ctx.keyBuf,
			{ kind: 'text', text: parsed.data.field },
			{ kind: 'text', text: parsed.data.value }
		);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	hdel: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z.object({ field: fieldSchema }).safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await hashDeleteField(ctx.client, ctx.keyBuf, { kind: 'text', text: parsed.data.field });
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	lset: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z
			.object({ index: indexSchema, value: z.string().max(MAX_VALUE) })
			.safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await listSetIndex(ctx.client, ctx.keyBuf, parsed.data.index, {
			kind: 'text',
			text: parsed.data.value
		});
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	ldel: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z.object({ index: indexSchema }).safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await listDeleteIndex(ctx.client, ctx.keyBuf, parsed.data.index);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	lpush: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z.object({ value: memberSchema }).safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await listPush(ctx.client, ctx.keyBuf, 'tail', [{ kind: 'text', text: parsed.data.value }]);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	sadd: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z.object({ member: memberSchema }).safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await setAdd(ctx.client, ctx.keyBuf, [{ kind: 'text', text: parsed.data.member }]);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	srem: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z.object({ member: memberSchema }).safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await setRemove(ctx.client, ctx.keyBuf, [{ kind: 'text', text: parsed.data.member }]);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	zadd: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z
			.object({ member: memberSchema, score: z.coerce.number().finite() })
			.safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await zSetAdd(ctx.client, ctx.keyBuf, {
			member: { kind: 'text', text: parsed.data.member },
			score: parsed.data.score
		});
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	zrem: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z.object({ member: memberSchema }).safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await zSetRemove(ctx.client, ctx.keyBuf, [{ kind: 'text', text: parsed.data.member }]);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	xadd: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z
			.object({ name: fieldSchema, value: z.string().max(MAX_VALUE) })
			.safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await streamAdd(ctx.client, ctx.keyBuf, [
			{
				name: { kind: 'text', text: parsed.data.name },
				value: { kind: 'text', text: parsed.data.value }
			}
		]);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	},

	xdel: async ({ request, locals, params }) => {
		const ctx = await keyContext(locals, params);
		const t = locals.i18n.t;
		const data = await payload(request);
		const parsed = z.object({ id: z.string().min(1) }).safeParse(data);
		if (!parsed.success) return invalid(parsed.error.issues, t);
		await streamDelete(ctx.client, ctx.keyBuf, [parsed.data.id]);
		backToKey(ctx.serverId, ctx.db, ctx.key, offsetOf(data));
	}
};

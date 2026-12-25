import { createClient } from 'redis';
import { buffers } from './type-mapping.ts';
import type { ServerConfig } from '#lib/server/config/schema.ts';

/** An open connection to one server, already SELECTed onto a database. */
export type RedisConnection = Awaited<ReturnType<typeof createConnection>>;

/**
 * Open a connection to one server and SELECT the given database. The caller must
 * `quit()` it — we keep no pool so config changes and switching servers stay simple.
 */
export async function createConnection(server: ServerConfig, db: number) {
	if (!Number.isInteger(db) || db < 0) throw new Error(`Invalid database index: ${db}`);
	// Connections live for one request: fail it at once instead of retrying behind its back.
	const once = { reconnectStrategy: false as const };
	const client = createClient({
		socket: server.path
			? { path: server.path, tls: server.tls, ...once }
			: server.tls
				? { host: server.host, port: server.port, tls: true as const, ...once }
				: { host: server.host, port: server.port, ...once },
		username: server.username,
		password: server.auth,
		database: db
	});
	// Without a listener, a connection lost between two commands (Redis restart, CLIENT KILL) is an
	// uncaught 'error' event that takes the whole process down. The commands themselves still reject.
	client.on('error', (caught: Error) => {
		console.error(`[redis] ${server.path ?? `${server.host}:${server.port}`}: ${caught.message}`);
	});
	await client.connect();
	return client;
}

/**
 * The same connection but returning `Buffer`s for bulk strings, so binary values
 * survive without lossy UTF-8 decoding. Same underlying socket; commands issued on
 * the buffers view take the alternate reply mapping.
 */
export function buffersView(client: RedisConnection) {
	return buffers(client);
}

/** Human-readable message for a failed connection (never leaks credentials). */
export function connectionErrorLabel(server: ServerConfig, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const target = server.path ?? `${server.host}:${server.port}`;
	return `Cannot connect to ${target}: ${message}`;
}

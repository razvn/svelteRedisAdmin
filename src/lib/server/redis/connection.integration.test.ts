import { describe, expect, test, vi } from 'vitest';
import type { ServerConfig } from '#lib/server/config/schema.ts';
import { createConnection } from './connection.ts';

const server = (port: number): ServerConfig => ({
	host: '127.0.0.1',
	port,
	db: 0,
	databases: 16,
	separator: ':',
	tls: false,
	auth: undefined,
	username: undefined,
	name: undefined,
	filter: undefined,
	path: undefined
});
const PORT = Number(process.env['REDIS_TEST_PORT'] ?? 33380);

const available = await createConnection(server(PORT), 0).then(
	(client) => client.quit().then(() => true),
	() => false
);

describe('createConnection', () => {
	test('rejects at once when nothing listens, instead of retrying for ever', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		await expect(createConnection(server(1), 0)).rejects.toThrow(/ECONNREFUSED/);
		log.mockRestore();
	});

	test.skipIf(!available)('a connection killed by the server does not crash the app', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const victim = await createConnection(server(PORT), 0);
		const admin = await createConnection(server(PORT), 0);
		// Without an 'error' listener this is an uncaught exception, which fails the run.
		await admin.sendCommand(['CLIENT', 'KILL', 'ID', String(await victim.clientId())]);
		await vi.waitFor(() => expect(log).toHaveBeenCalled());
		await expect(victim.ping()).rejects.toThrow();
		await admin.quit();
		log.mockRestore();
	});
});

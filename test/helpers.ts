/**
 * Shared set-up for the API tests (run with `npm test`).
 *
 * - Uses a separate database that the tests wipe, so MYSQL_DATABASE must end in "_test".
 * - Starts the real Express app on a spare port and calls it with fetch.
 * - Signs its own Cognito-style ID tokens with a test key, and tells the real token
 *   verifier to trust that key, so requireAuth runs unchanged without calling AWS.
 */
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { type AddressInfo } from 'node:net';
import { type Server } from 'node:http';
import { type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import pool, { runQuery, closeConnection } from '../src/dbconn.ts';
import { type PoolConnection } from 'mysql2/promise';
import { ensureSchema } from '../src/initSchema.ts';
import { idTokenVerifier } from '../src/cognito.ts';
import { createApp } from '../src/createApp.ts';
import { type Role } from '../src/object/Role.ts';

if (!process.env.MYSQL_DATABASE?.endsWith('_test')) {
    console.error(`Refusing to run: the tests wipe the database, and "${process.env.MYSQL_DATABASE}" doesn't end in _test`);
    process.exit(1);
}

// ---------- tokens ----------

const KEY_ID = 'test-key';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
idTokenVerifier.cacheJwks({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: KEY_ID, alg: 'RS256', use: 'sig' }] } as never);

const POOL_ID = process.env.COGNITO_USER_POOL_ID!;
const ISSUER = `https://cognito-idp.${POOL_ID.split('_')[0]}.amazonaws.com/${POOL_ID}`;

const base64url = (value: object | Buffer) =>
    (Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))).toString('base64url');

/** A signed ID token like the one Cognito gives the browser. `expired` makes one that's an hour old. */
export function makeToken(claims: { sub: string; email: string; email_verified?: boolean }, expired = false): string {
    const now = Math.floor(Date.now() / 1000) - (expired ? 7200 : 0);
    const header = { alg: 'RS256', kid: KEY_ID, typ: 'JWT' };
    const payload = {
        email_verified: true, ...claims,
        iss: ISSUER, aud: process.env.COGNITO_CLIENT_ID, token_use: 'id',
        auth_time: now, iat: now, exp: now + 3600,
    };
    const unsigned = `${base64url(header)}.${base64url(payload)}`;
    return `${unsigned}.${base64url(sign('sha256', Buffer.from(unsigned), privateKey))}`;
}

// ---------- database ----------

async function withConnection(work: (conn: PoolConnection) => Promise<void>): Promise<void> {
    const conn = await pool.getConnection();
    try {
        await work(conn);
    } finally {
        conn.release();
    }
}

/** Drops every table and builds the schema again from db/init, the same way the API does on a new database. */
export async function resetDatabase(): Promise<void> {
    const tables = await runQuery<RowDataPacket[]>(
        'SELECT TABLE_NAME AS name FROM information_schema.tables WHERE table_schema = DATABASE()');
    // One connection for all of it: FOREIGN_KEY_CHECKS only applies to the connection that sets it
    await withConnection(async conn => {
        await conn.query('SET FOREIGN_KEY_CHECKS = 0');
        for (const { name } of tables) await conn.query(`DROP TABLE \`${name}\``);
        await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    });
    await ensureSchema();
}

export type TestPerson = { staff_id: number; first_name: string; token: string };

/** Adds a staff member straight into the database (skipping Cognito) and gives back a token for them. */
export async function addStaff(options: {
    first_name: string;
    access_level?: 'manager' | 'staff';
    roles?: Role[];
    min_rest_hours?: number;
    max_weekly_hours?: number | null;
    is_active?: boolean;
}): Promise<TestPerson> {
    const sub = randomUUID();
    const email = `${options.first_name.toLowerCase()}.${sub.slice(0, 8)}@example.com`;
    const result = await runQuery<ResultSetHeader>(
        `INSERT INTO staff (first_name, last_name, email, cognito_sub, access_level, min_rest_hours, max_weekly_hours, is_active)
         VALUES (?, 'Test', ?, ?, ?, ?, ?, ?)`,
        [options.first_name, email, sub, options.access_level ?? 'staff', options.min_rest_hours ?? 11,
         options.max_weekly_hours ?? null, options.is_active ?? true]
    );
    const roles = options.roles ?? [];
    for (const [i, role] of roles.entries()) {
        await runQuery('INSERT INTO staff_roles (staff_id, role, is_primary) VALUES (?, ?, ?)', [result.insertId, role, i === 0]);
    }
    return { staff_id: result.insertId, first_name: options.first_name, token: makeToken({ sub, email }) };
}

// ---------- HTTP ----------

let server: Server | null = null;
let baseUrl = '';

export async function startServer(): Promise<void> {
    server = createApp().listen(0);
    await new Promise(resolve => server!.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Stops the server and closes the database pool, so the test process can exit. */
export async function stopServer(): Promise<void> {
    await new Promise(resolve => server?.close(resolve));
    await closeConnection();
}

/** Calls the API. `who` is a person from addStaff, a raw token string, or null for no token. */
export async function api(who: TestPerson | string | null, method: string, path: string, body?: unknown) {
    const token = typeof who === 'string' ? who : who?.token;
    const response = await fetch(baseUrl + path, {
        method,
        headers: {
            ...(token && { Authorization: `Bearer ${token}` }),
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
}

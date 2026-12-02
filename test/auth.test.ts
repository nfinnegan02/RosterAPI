import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { type RowDataPacket } from 'mysql2/promise';
import { runQuery } from '../src/dbconn.ts';
import { resetDatabase, startServer, stopServer, addStaff, makeToken, api, type TestPerson } from './helpers.ts';

describe('Signing in (Cognito ID tokens)', () => {
    let manager: TestPerson;
    let waiter: TestPerson;

    before(async () => {
        await resetDatabase();
        await startServer();
        manager = await addStaff({ first_name: 'Maura', access_level: 'manager', roles: ['host'] });
        waiter = await addStaff({ first_name: 'Wes', roles: ['waiter'] });
    });
    after(stopServer);

    it('rejects a request with no token', async () => {
        const res = await api(null, 'GET', '/api/auth/me');
        assert.equal(res.status, 401);
        assert.equal(res.body.error, 'Not signed in');
    });

    it('rejects a token that is not signed by the user pool', async () => {
        const res = await api('not-a-real-token', 'GET', '/api/auth/me');
        assert.equal(res.status, 401);
    });

    it('rejects an expired token', async () => {
        const [row] = await runQuery<RowDataPacket[]>('SELECT cognito_sub, email FROM staff WHERE staff_id = ?', [waiter.staff_id]);
        const res = await api(makeToken({ sub: row.cognito_sub, email: row.email }, true), 'GET', '/api/auth/me');
        assert.equal(res.status, 401);
    });

    it('returns the signed-in staff member', async () => {
        const res = await api(waiter, 'GET', '/api/auth/me');
        assert.equal(res.status, 200);
        assert.equal(res.body.staff_id, waiter.staff_id);
        assert.equal(res.body.access_level, 'staff');
    });

    it('turns away a Cognito user who is not on the staff list', async () => {
        const res = await api(makeToken({ sub: 'someone-else', email: 'stranger@example.com' }), 'GET', '/api/auth/me');
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'NO_STAFF_ACCOUNT');
    });

    it('links a new staff member to their Cognito user by verified email on first sign-in', async () => {
        await runQuery("INSERT INTO staff (first_name, last_name, email) VALUES ('Nora', 'New', 'nora@example.com')");
        const res = await api(makeToken({ sub: 'nora-sub', email: 'Nora@Example.com' }), 'GET', '/api/auth/me');
        assert.equal(res.status, 200);
        assert.equal(res.body.first_name, 'Nora');
        const [row] = await runQuery<RowDataPacket[]>("SELECT cognito_sub FROM staff WHERE email = 'nora@example.com'");
        assert.equal(row.cognito_sub, 'nora-sub');
    });

    it('does not link by email unless Cognito has verified it', async () => {
        await runQuery("INSERT INTO staff (first_name, last_name, email) VALUES ('Una', 'Verified', 'una@example.com')");
        const token = makeToken({ sub: 'una-sub', email: 'una@example.com', email_verified: false });
        assert.equal((await api(token, 'GET', '/api/auth/me')).status, 403);
    });

    it('locks out deactivated staff straight away', async () => {
        const leaver = await addStaff({ first_name: 'Lee', roles: ['chef'] });
        assert.equal((await api(leaver, 'GET', '/api/auth/me')).status, 200);
        await runQuery('UPDATE staff SET is_active = FALSE WHERE staff_id = ?', [leaver.staff_id]);
        assert.equal((await api(leaver, 'GET', '/api/auth/me')).status, 403);
    });

    it('keeps manager pages for managers', async () => {
        assert.equal((await api(waiter, 'GET', '/api/staffing')).status, 403);
        assert.equal((await api(waiter, 'GET', '/api/rosters?week=2030-01-07')).status, 403);
        assert.equal((await api(manager, 'GET', '/api/staffing')).status, 200);
    });
});

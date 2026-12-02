import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, startServer, stopServer, addStaff, api, type TestPerson } from './helpers.ts';

const line = (overrides: object = {}) =>
    ({ day_of_week: 0, role: 'waiter', start_time: '09:00', end_time: '17:00', quantity: 2, ...overrides });

describe('Staffing needs', () => {
    let manager: TestPerson;

    before(async () => {
        await resetDatabase();
        await startServer();
        manager = await addStaff({ first_name: 'Maura', access_level: 'manager' });
    });
    after(stopServer);

    it('starts empty', async () => {
        const res = await api(manager, 'GET', '/api/staffing');
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, []);
    });

    it('saves the whole list and gives it back sorted by day and time', async () => {
        const requirements = [
            line({ day_of_week: 5, role: 'bartender', start_time: '18:00', end_time: '02:00', quantity: 1 }),
            line({ day_of_week: 0, role: 'chef', start_time: '12:00', end_time: '20:00' }),
            line(),
        ];
        const put = await api(manager, 'PUT', '/api/staffing', { requirements });
        assert.equal(put.status, 200);
        const get = await api(manager, 'GET', '/api/staffing');
        assert.deepEqual(get.body.map((r: { role: string; start_time: string }) => `${r.role} ${r.start_time}`),
            ['waiter 09:00', 'chef 12:00', 'bartender 18:00']);
    });

    it('replaces the old list rather than adding to it', async () => {
        await api(manager, 'PUT', '/api/staffing', { requirements: [line({ role: 'host' })] });
        const get = await api(manager, 'GET', '/api/staffing');
        assert.equal(get.body.length, 1);
        assert.equal(get.body[0].role, 'host');
    });

    for (const [label, bad, message] of [
        ['an unknown role', line({ role: 'pilot' }), 'Line 1: choose a role'],
        ['a day outside Monday–Sunday', line({ day_of_week: 7 }), 'Line 1: choose a day'],
        ['a badly written time', line({ start_time: '9am' }), 'Line 1: start time must be like 09:00'],
        ['the same start and end', line({ end_time: '09:00' }), 'Line 1: start and end times are the same'],
        ['nobody needed', line({ quantity: 0 }), 'Line 1: number needed must be from 1 to 50'],
    ] as const) {
        it(`refuses ${label}`, async () => {
            const res = await api(manager, 'PUT', '/api/staffing', { requirements: [bad] });
            assert.equal(res.status, 400);
            assert.equal(res.body.error, message);
        });
    }

    it('refuses a body without a list', async () => {
        assert.equal((await api(manager, 'PUT', '/api/staffing', {})).status, 400);
    });
});

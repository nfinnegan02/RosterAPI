import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, startServer, stopServer, addStaff, api, type TestPerson } from './helpers.ts';

const WEEK = '2030-03-04';

describe('Publishing the roster', () => {
    let manager: TestPerson, chef: TestPerson;
    let rosterId: number;

    before(async () => {
        await resetDatabase();
        await startServer();
        manager = await addStaff({ first_name: 'Maura', access_level: 'manager' });
        chef = await addStaff({ first_name: 'Cian', roles: ['chef'] });
        rosterId = (await api(manager, 'GET', `/api/rosters?week=${WEEK}`)).body.roster_id;
        await api(manager, 'POST', `/api/rosters/${rosterId}/shifts`,
            { role: 'chef', staff_id: chef.staff_id, start_at: `${WEEK}T09:00`, end_at: `${WEEK}T17:00` });
    });
    after(stopServer);

    it('keeps a draft roster hidden from staff', async () => {
        const res = await api(chef, 'GET', `/api/rota?week=${WEEK}`);
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.shifts, []);
    });

    it('shows staff the roster once it is published', async () => {
        const publish = await api(manager, 'PUT', `/api/rosters/${rosterId}/publish`);
        assert.equal(publish.status, 200);
        assert.equal(publish.body.status, 'published');

        const res = await api(chef, 'GET', `/api/rota?week=${WEEK}`);
        assert.equal(res.body.shifts.length, 1);
        assert.equal(res.body.shifts[0].first_name, 'Cian');
        assert.equal(res.body.shifts[0].email, undefined, 'staff never see each other\'s emails');
    });

    it('keeps later edits private until the manager publishes again', async () => {
        await api(manager, 'POST', `/api/rosters/${rosterId}/shifts`,
            { role: 'chef', staff_id: chef.staff_id, start_at: '2030-03-06T09:00', end_at: '2030-03-06T17:00' });
        assert.equal((await api(chef, 'GET', `/api/rota?week=${WEEK}`)).body.shifts.length, 1);

        await api(manager, 'PUT', `/api/rosters/${rosterId}/publish`);
        assert.equal((await api(chef, 'GET', `/api/rota?week=${WEEK}`)).body.shifts.length, 2);
    });

    it("doesn't let staff publish", async () => {
        assert.equal((await api(chef, 'PUT', `/api/rosters/${rosterId}/publish`)).status, 403);
    });
});

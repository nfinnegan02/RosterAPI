import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { runQuery } from '../src/dbconn.ts';
import { resetDatabase, startServer, stopServer, addStaff, api, type TestPerson } from './helpers.ts';

const WEEK = '2030-02-04';   // Monday
const MON = '2030-02-04';
const TUE = '2030-02-05';

describe('Shift rules', () => {
    let manager: TestPerson, conor: TestPerson, part: TestPerson;
    let rosterId: number;

    before(async () => {
        await resetDatabase();
        await startServer();
        manager = await addStaff({ first_name: 'Maura', access_level: 'manager' });
        conor = await addStaff({ first_name: 'Conor', roles: ['bartender', 'waiter'], min_rest_hours: 11 });
        part = await addStaff({ first_name: 'Pat', roles: ['waiter'], max_weekly_hours: 10 });
        rosterId = (await api(manager, 'GET', `/api/rosters?week=${WEEK}`)).body.roster_id;
    });
    beforeEach(() => runQuery('DELETE FROM shifts'));
    after(stopServer);

    const add = (who: TestPerson, role: string, start: string, end: string) =>
        api(manager, 'POST', `/api/rosters/${rosterId}/shifts`, { role, staff_id: who.staff_id, start_at: start, end_at: end });

    it('allows back-to-back shifts with no rest between them', async () => {
        assert.equal((await add(conor, 'bartender', `${MON}T12:30`, `${MON}T18:00`)).status, 201);
        assert.equal((await add(conor, 'waiter', `${MON}T18:00`, `${MON}T23:00`)).status, 201);
        assert.equal((await add(conor, 'bartender', `${MON}T08:00`, `${MON}T12:30`)).status, 201, 'straight before is fine too');
    });

    it('needs the full rest when there is a gap, however short', async () => {
        await add(conor, 'bartender', `${MON}T12:30`, `${MON}T18:00`);
        const res = await add(conor, 'bartender', `${MON}T18:30`, `${MON}T23:00`);
        assert.equal(res.status, 409);
        assert.match(res.body.error, /needs 11 hours' rest/);
    });

    it('measures rest from the end of the whole back-to-back stretch', async () => {
        await add(conor, 'bartender', `${MON}T12:30`, `${MON}T18:00`);
        await add(conor, 'bartender', `${MON}T18:00`, `${MON}T23:00`);
        const tooSoon = await add(conor, 'bartender', `${TUE}T07:00`, `${TUE}T12:00`);   // 8h after 23:00
        assert.equal(tooSoon.status, 409);
        assert.equal((await add(conor, 'bartender', `${TUE}T10:00`, `${TUE}T15:00`)).status, 201);   // 11h after
    });

    it('limits a back-to-back stretch to 16 hours', async () => {
        await add(conor, 'bartender', `${MON}T12:30`, `${MON}T23:00`);
        const res = await add(conor, 'bartender', `${MON}T05:00`, `${MON}T12:30`);
        assert.equal(res.status, 409);
        assert.match(res.body.error, /18 hours in a row/);
    });

    it('does not let shifts overlap', async () => {
        await add(conor, 'bartender', `${MON}T12:00`, `${MON}T18:00`);
        const res = await add(conor, 'waiter', `${MON}T17:00`, `${MON}T20:00`);
        assert.equal(res.status, 409);
        assert.match(res.body.error, /overlaps/);
    });

    it("keeps to someone's weekly hours limit", async () => {
        assert.equal((await add(part, 'waiter', `${MON}T09:00`, `${MON}T15:00`)).status, 201);
        const res = await add(part, 'waiter', `${TUE}T09:00`, `${TUE}T15:00`);
        assert.equal(res.status, 409);
        assert.match(res.body.error, /12 hours this week \(their limit is 10\)/);
    });

    it("only gives people roles they're set up for", async () => {
        const res = await add(part, 'chef', `${MON}T09:00`, `${MON}T15:00`);
        assert.equal(res.status, 409);
        assert.match(res.body.error, /isn't set up to work as chef/);
    });

    it('keeps shifts inside the roster week', async () => {
        const res = await add(conor, 'bartender', '2030-02-11T09:00', '2030-02-11T15:00');
        assert.equal(res.status, 409);
    });

    it('refuses a shift that ends before it starts', async () => {
        const res = await add(conor, 'bartender', `${MON}T15:00`, `${MON}T09:00`);
        assert.equal(res.status, 400);
    });
});

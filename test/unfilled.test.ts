import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, startServer, stopServer, addStaff, api, type TestPerson } from './helpers.ts';

type Shift = { shift_id: number; role: string; staff_id: number | null; start_at: string; end_at: string };

const WEEK = '2030-01-07';        // a Monday well in the future
const MON = '2030-01-07';
const PAST_WEEK = '2020-01-06';

/** Unfilled shifts as 'role HH:MM-HH:MM', sorted, so tests can compare lists. */
const unfilled = (shifts: Shift[]) => shifts
    .filter(s => s.staff_id === null)
    .map(s => `${s.role} ${s.start_at.slice(11)}-${s.end_at.slice(11)}`)
    .sort();

describe('Unfilled shifts from the staffing needs', () => {
    let manager: TestPerson, chef: TestPerson, bar: TestPerson, waiter: TestPerson;
    let rosterId: number;

    before(async () => {
        await resetDatabase();
        await startServer();
        manager = await addStaff({ first_name: 'Maura', access_level: 'manager' });
        chef = await addStaff({ first_name: 'Cian', roles: ['chef'] });
        bar = await addStaff({ first_name: 'Conor', roles: ['bartender'] });
        waiter = await addStaff({ first_name: 'Niamh', roles: ['waiter'] });

        const needs = [
            { day_of_week: 0, role: 'chef', start_time: '09:00', end_time: '13:00', quantity: 1 },
            { day_of_week: 0, role: 'bartender', start_time: '12:30', end_time: '18:00', quantity: 1 },
            { day_of_week: 0, role: 'bartender', start_time: '18:00', end_time: '23:00', quantity: 1 },
            { day_of_week: 0, role: 'waiter', start_time: '09:00', end_time: '15:00', quantity: 2 },
            { day_of_week: 6, role: 'bartender', start_time: '20:00', end_time: '02:00', quantity: 1 },   // overnight
        ];
        assert.equal((await api(manager, 'PUT', '/api/staffing', { requirements: needs })).status, 200);
    });
    after(stopServer);

    const addShift = async (who: TestPerson | null, role: string, start: string, end: string) => {
        const res = await api(manager, 'POST', `/api/rosters/${rosterId}/shifts`,
            { role, staff_id: who?.staff_id ?? null, start_at: `${MON}T${start}`, end_at: `${MON}T${end}` });
        assert.equal(res.status, 201, res.body.error);
        return res.body as { shift: Shift; shifts: Shift[] };
    };

    it('fills a new week with the staffing needs the first time it is opened', async () => {
        const res = await api(manager, 'GET', `/api/rosters?week=${WEEK}`);
        assert.equal(res.status, 200);
        rosterId = res.body.roster_id;
        assert.deepEqual(unfilled(res.body.shifts), [
            'bartender 12:30-18:00', 'bartender 18:00-23:00', 'bartender 20:00-02:00',
            'chef 09:00-13:00', 'waiter 09:00-15:00', 'waiter 09:00-15:00',
        ]);
        const overnight = res.body.shifts.find((s: Shift) => s.start_at === '2030-01-13T20:00');
        assert.equal(overnight.end_at, '2030-01-14T02:00', 'Sunday 20:00–02:00 ends on Monday');
    });

    it('does not add them again when the week is opened again', async () => {
        const res = await api(manager, 'GET', `/api/rosters?week=${WEEK}`);
        assert.equal(res.body.shifts.length, 6);
    });

    it('leaves past weeks empty', async () => {
        const res = await api(manager, 'GET', `/api/rosters?week=${PAST_WEEK}`);
        assert.deepEqual(res.body.shifts, []);
    });

    it('removes an unfilled shift when someone works the whole of it', async () => {
        const { shifts } = await addShift(chef, 'chef', '09:00', '17:00');   // longer than the 09:00–13:00 need
        assert.ok(!unfilled(shifts).includes('chef 09:00-13:00'));
    });

    it('lets one long shift cover two needs back to back', async () => {
        const { shifts } = await addShift(bar, 'bartender', '12:30', '23:00');
        assert.ok(!unfilled(shifts).includes('bartender 12:30-18:00'));
        assert.ok(!unfilled(shifts).includes('bartender 18:00-23:00'));
    });

    it('does not count a shift that only covers part of a need', async () => {
        const { shifts } = await addShift(waiter, 'waiter', '10:00', '15:00');   // misses 09:00–10:00
        assert.equal(unfilled(shifts).filter(s => s === 'waiter 09:00-15:00').length, 2);
        await api(manager, 'DELETE', `/api/shifts/${shifts.find(s => s.staff_id === waiter.staff_id)!.shift_id}`);
    });

    it('assigning someone to an unfilled shift moves it out of the Unfilled row', async () => {
        const week = await api(manager, 'GET', `/api/rosters?week=${WEEK}`);
        const open = week.body.shifts.find((s: Shift) => s.staff_id === null && s.role === 'waiter');
        const res = await api(manager, 'PUT', `/api/shifts/${open.shift_id}`,
            { role: 'waiter', staff_id: waiter.staff_id, start_at: open.start_at, end_at: open.end_at });
        assert.equal(res.status, 200, res.body.error);
        assert.equal(res.body.shift.staff_id, waiter.staff_id);
        assert.deepEqual(unfilled(res.body.shifts).filter(s => s.startsWith('waiter')), ['waiter 09:00-15:00']);
    });

    it("brings the unfilled shift back when someone's covering shift is deleted", async () => {
        const week = await api(manager, 'GET', `/api/rosters?week=${WEEK}`);
        const chefShift = week.body.shifts.find((s: Shift) => s.staff_id === chef.staff_id);
        const res = await api(manager, 'DELETE', `/api/shifts/${chefShift.shift_id}`);
        assert.equal(res.status, 200);
        assert.ok(unfilled(res.body.shifts).includes('chef 09:00-13:00'));
    });

    it('lets the manager delete an unfilled shift without it coming straight back', async () => {
        const week = await api(manager, 'GET', `/api/rosters?week=${WEEK}`);
        const open = week.body.shifts.find((s: Shift) => s.staff_id === null && s.role === 'chef');
        const res = await api(manager, 'DELETE', `/api/shifts/${open.shift_id}`);
        assert.ok(!unfilled(res.body.shifts).includes('chef 09:00-13:00'));
    });

    it('"Fill from staffing needs" puts back what is missing, and does nothing the second time', async () => {
        const first = await api(manager, 'POST', `/api/rosters/${rosterId}/fill`);
        assert.equal(first.status, 200);
        assert.deepEqual({ added: first.body.added, removed: first.body.removed }, { added: 1, removed: 0 });
        assert.ok(unfilled(first.body.shifts).includes('chef 09:00-13:00'));

        const second = await api(manager, 'POST', `/api/rosters/${rosterId}/fill`);
        assert.deepEqual({ added: second.body.added, removed: second.body.removed }, { added: 0, removed: 0 });
    });

    it('keeps an unfilled shift the manager adds by hand while they edit the roster', async () => {
        const res = await addShift(null, 'host', '17:00', '22:00');
        assert.ok(unfilled(res.shifts).includes('host 17:00-22:00'));
    });

    it('"Fill from staffing needs" rebuilds the Unfilled row after the needs change', async () => {
        // Waiters now 10:00–16:00 instead of 09:00–15:00, and no chef needed
        const needs = [
            { day_of_week: 0, role: 'bartender', start_time: '12:30', end_time: '18:00', quantity: 1 },
            { day_of_week: 0, role: 'bartender', start_time: '18:00', end_time: '23:00', quantity: 1 },
            { day_of_week: 0, role: 'waiter', start_time: '10:00', end_time: '16:00', quantity: 2 },
            { day_of_week: 6, role: 'bartender', start_time: '20:00', end_time: '02:00', quantity: 1 },
        ];
        await api(manager, 'PUT', '/api/staffing', { requirements: needs });
        const res = await api(manager, 'POST', `/api/rosters/${rosterId}/fill`);
        assert.equal(res.status, 200);
        // Niamh's 09:00–15:00 doesn't cover 10:00–16:00, so both waiters are needed.
        // Gone: the old waiter and chef placeholders, and the hand-added host shift.
        assert.deepEqual(unfilled(res.body.shifts),
            ['bartender 20:00-02:00', 'waiter 10:00-16:00', 'waiter 10:00-16:00']);
        assert.deepEqual({ added: res.body.added, removed: res.body.removed }, { added: 2, removed: 3 });
    });

    it('never removes or changes shifts people are assigned to', async () => {
        const week = await api(manager, 'GET', `/api/rosters?week=${WEEK}`);
        const assigned = week.body.shifts.filter((s: Shift) => s.staff_id !== null);
        await api(manager, 'PUT', '/api/staffing', { requirements: [] });   // nothing needed any more
        const after = await api(manager, 'POST', `/api/rosters/${rosterId}/fill`);
        assert.deepEqual(after.body.shifts.filter((s: Shift) => s.staff_id !== null), assigned);
    });
});

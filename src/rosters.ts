import { Router, type Request, type Response } from 'express';
import { type Connection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { runQuery, withTransaction } from './dbconn.ts';
import { requireAuth, requireManager, type AuthUser } from './auth.ts';
import { logAudit } from './audit.ts';
import { isRole, type Role } from './object/Role.ts';
import { loadRequirements } from './staffing.ts';

/**
 * Dates and times travel as plain local strings, never JS Dates, so nothing
 * gets shifted by time zones on the way through (same approach as availability.ts).
 *   week_start: 'YYYY-MM-DD' (always a Monday)
 *   start_at / end_at: 'YYYY-MM-DDTHH:MM'
 * Strings in these formats sort and compare correctly as plain text.
 */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
const MAX_SHIFT_HOURS = 16;
const MAX_NOTES_LENGTH = 255;

type Shift = {
    shift_id: number;
    roster_id: number;
    role: Role;
    staff_id: number | null;   // null = unfilled
    start_at: string;
    end_at: string;
    notes: string | null;
};

type Roster = {
    roster_id: number;
    week_start: string;
    status: 'draft' | 'published';
    published_at: string | null;
    /** Published, but shifts have been changed since. */
    has_unpublished_changes: boolean;
};

// ---------- helpers ----------

/** Is this a real calendar date that falls on a Monday? */
function isMonday(value: string): boolean {
    if (!DATE_PATTERN.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value && date.getUTCDay() === 1;
}

function isRealDateTime(value: string): boolean {
    if (!DATETIME_PATTERN.test(value)) return false;
    const date = new Date(`${value}:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 16) === value;
}

/** 'YYYY-MM-DD' plus n days. */
function addDays(day: string, n: number): string {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + n);
    return date.toISOString().slice(0, 10);
}

/** 'YYYY-MM-DDTHH:MM' plus n hours. */
function addHours(dateTime: string, n: number): string {
    return new Date(Date.parse(`${dateTime}:00Z`) + n * 3_600_000).toISOString().slice(0, 16);
}

function hoursBetween(start: string, end: string): number {
    return (Date.parse(`${end}:00Z`) - Date.parse(`${start}:00Z`)) / 3_600_000;
}

/** Reads :id from the URL, or null if it isn't a positive whole number. */
function idParam(req: Request): number | null {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
}

const SHIFT_COLUMNS = `
    shift_id, roster_id, role, staff_id,
    DATE_FORMAT(start_at, '%Y-%m-%dT%H:%i') AS start_at,
    DATE_FORMAT(end_at, '%Y-%m-%dT%H:%i') AS end_at,
    notes`;

const ROSTER_COLUMNS = `
    roster_id, DATE_FORMAT(week_start, '%Y-%m-%d') AS week_start, status,
    DATE_FORMAT(published_at, '%Y-%m-%dT%H:%i') AS published_at,
    (status = 'published' AND updated_at > published_at) AS has_unpublished_changes`;

function toShift(row: RowDataPacket): Shift {
    return {
        shift_id: row.shift_id,
        roster_id: row.roster_id,
        role: row.role,
        staff_id: row.staff_id,
        start_at: row.start_at,
        end_at: row.end_at,
        notes: row.notes,
    };
}

function toRoster(row: RowDataPacket): Roster {
    return {
        roster_id: row.roster_id,
        week_start: row.week_start,
        status: row.status,
        published_at: row.published_at,
        has_unpublished_changes: Boolean(row.has_unpublished_changes),
    };
}

async function loadRoster(rosterId: number): Promise<Roster | null> {
    const [row] = await runQuery<RowDataPacket[]>(`SELECT ${ROSTER_COLUMNS} FROM rosters WHERE roster_id = ?`, [rosterId]);
    return row ? toRoster(row) : null;
}

async function loadShift(shiftId: number): Promise<Shift | null> {
    const [row] = await runQuery<RowDataPacket[]>(`SELECT ${SHIFT_COLUMNS} FROM shifts WHERE shift_id = ?`, [shiftId]);
    return row ? toShift(row) : null;
}

/** Marks the roster as changed, so a published roster shows "unpublished changes". */
async function touchRoster(rosterId: number): Promise<void> {
    await runQuery<ResultSetHeader>('UPDATE rosters SET updated_at = NOW() WHERE roster_id = ?', [rosterId]);
}

type ShiftInput = Omit<Shift, 'shift_id' | 'roster_id'>;

/** Checks the request body's shape. Returns the cleaned shift or an error message. */
function parseShiftBody(body: unknown): ShiftInput | { error: string } {
    const { role, staff_id, start_at, end_at, notes } = (body ?? {}) as Record<string, unknown>;

    if (!isRole(role)) return { error: 'Invalid or missing role' };

    const staffId = staff_id ?? null;
    if (staffId !== null && !(Number.isInteger(staffId) && (staffId as number) > 0)) {
        return { error: 'staff_id must be null (unfilled) or a staff id' };
    }
    if (typeof start_at !== 'string' || !isRealDateTime(start_at)) {
        return { error: 'start_at must be a date and time like 2026-12-07T09:00' };
    }
    if (typeof end_at !== 'string' || !isRealDateTime(end_at)) {
        return { error: 'end_at must be a date and time like 2026-12-07T17:00' };
    }
    if (end_at <= start_at) return { error: 'The shift must end after it starts' };
    if (hoursBetween(start_at, end_at) > MAX_SHIFT_HOURS) {
        return { error: `A shift can't be longer than ${MAX_SHIFT_HOURS} hours` };
    }
    if (notes !== undefined && notes !== null && typeof notes !== 'string') return { error: 'notes must be text' };
    if (typeof notes === 'string' && notes.length > MAX_NOTES_LENGTH) {
        return { error: `Notes can be at most ${MAX_NOTES_LENGTH} characters` };
    }

    return {
        role,
        staff_id: staffId as number | null,
        start_at,
        end_at,
        notes: typeof notes === 'string' && notes.trim() ? notes.trim() : null,
    };
}

/**
 * Checks a shift against the database: it starts in the roster's week, and the
 * person (if any) is active, can work that role and isn't already on another shift then,
 * gets their minimum rest, and stays under their weekly hours. Back-to-back shifts count
 * as one stretch of work: no rest is needed between them, but the stretch can't be
 * longer than MAX_SHIFT_HOURS.
 * Returns an error message, or null if it's fine.
 */
async function checkShiftRules(roster: Roster, shift: ShiftInput, ignoreShiftId: number | null): Promise<string | null> {
    const shiftDay = shift.start_at.slice(0, 10);
    if (shiftDay < roster.week_start || shiftDay >= addDays(roster.week_start, 7)) {
        return `The shift must start in the week of ${roster.week_start}`;
    }

    if (shift.staff_id === null) return null;

    const people = await runQuery<RowDataPacket[]>(
        `SELECT s.first_name, s.is_active, s.min_rest_hours, s.max_weekly_hours, sr.role
         FROM staff s
         LEFT JOIN staff_roles sr ON sr.staff_id = s.staff_id AND sr.role = ?
         WHERE s.staff_id = ?`,
        [shift.role, shift.staff_id]
    );
    const person = people[0];
    if (!person) return 'That staff member does not exist';
    if (!person.is_active) return `${person.first_name} is inactive and can't be given shifts`;
    if (!person.role) return `${person.first_name} isn't set up to work as ${shift.role}`;

    const clashes = await runQuery<RowDataPacket[]>(
        `SELECT 1 FROM shifts
         WHERE staff_id = ? AND shift_id <> ? AND start_at < ? AND end_at > ?
         LIMIT 1`,
        [shift.staff_id, ignoreShiftId ?? 0, shift.end_at, shift.start_at]
    );
    if (clashes.length > 0) return `${person.first_name} already has a shift that overlaps this one`;

    // Shifts that start the moment this one ends (or end as it starts) run on from it:
    // they're one stretch of work, e.g. bar 12:30–18:00 then waiter 18:00–23:00
    const rest = Number(person.min_rest_hours);
    const reach = rest + MAX_SHIFT_HOURS;   // far enough to find anything that matters on either side
    const nearby = await runQuery<RowDataPacket[]>(
        `SELECT DATE_FORMAT(start_at, '%Y-%m-%dT%H:%i') AS start_at, DATE_FORMAT(end_at, '%Y-%m-%dT%H:%i') AS end_at
         FROM shifts
         WHERE staff_id = ? AND shift_id <> ?
           AND start_at < DATE_ADD(?, INTERVAL ? HOUR)
           AND end_at > DATE_SUB(?, INTERVAL ? HOUR)
         ORDER BY start_at`,
        [shift.staff_id, ignoreShiftId ?? 0, shift.end_at, reach, shift.start_at, reach]
    ) as { start_at: string; end_at: string }[];

    const stretch = { start_at: shift.start_at, end_at: shift.end_at };
    const others = [...nearby];
    for (let grew = true; grew;) {
        grew = false;
        for (const [i, other] of others.entries()) {
            if (other.end_at === stretch.start_at || other.start_at === stretch.end_at) {
                if (other.start_at < stretch.start_at) stretch.start_at = other.start_at;
                if (other.end_at > stretch.end_at) stretch.end_at = other.end_at;
                others.splice(i, 1);
                grew = true;
                break;
            }
        }
    }
    const stretchHours = hoursBetween(stretch.start_at, stretch.end_at);
    if (stretchHours > MAX_SHIFT_HOURS) {
        return `${person.first_name} would work ${formatHours(stretchHours)} hours in a row ` +
            `(${describeShift(stretch.start_at, stretch.end_at)}); the most is ${MAX_SHIFT_HOURS}`;
    }

    // Minimum rest before and after that stretch of work
    if (rest > 0) {
        const restStart = addHours(stretch.start_at, -rest);
        const restEnd = addHours(stretch.end_at, rest);
        const other = others.find(o => o.start_at < restEnd && o.end_at > restStart);
        if (other) {
            return `${person.first_name} needs ${rest} hours' rest between shifts, ` +
                `but also works ${describeShift(other.start_at, other.end_at)}`;
        }
    }

    // Maximum hours in this roster week, if the manager has set one for this person
    if (person.max_weekly_hours !== null) {
        const limit = Number(person.max_weekly_hours);
        const [row] = await runQuery<RowDataPacket[]>(
            `SELECT COALESCE(SUM(TIMESTAMPDIFF(MINUTE, start_at, end_at)), 0) AS minutes
             FROM shifts
             WHERE staff_id = ? AND roster_id = ? AND shift_id <> ?`,
            [shift.staff_id, roster.roster_id, ignoreShiftId ?? 0]
        );
        const total = Number(row.minutes) / 60 + hoursBetween(shift.start_at, shift.end_at);
        if (total > limit) {
            return `This would give ${person.first_name} ${formatHours(total)} hours this week ` +
                `(their limit is ${limit})`;
        }
    }

    return null;
}

/** 9.5 -> '9.5', 40 -> '40' */
function formatHours(hours: number): string {
    return String(Math.round(hours * 10) / 10);
}

/** '2026-12-02' -> 'Wed 2 Dec' (read as UTC so the server's time zone can't change the day) */
function describeDay(day: string): string {
    return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IE', {
        weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
    }).replace(',', '');   // 'Wed, 2 Dec' -> 'Wed 2 Dec'
}

/**
 * ('2026-12-02T09:00', '2026-12-02T17:00') -> 'Wed 2 Dec, 09:00–17:00'
 * ('2026-12-02T18:00', '2026-12-03T01:00') -> 'Wed 2 Dec, 18:00–01:00 (finishing Thu 3 Dec)'
 */
function describeShift(start: string, end: string): string {
    const startDay = start.slice(0, 10);
    const endDay = end.slice(0, 10);
    const times = `${describeDay(startDay)}, ${start.slice(11)}–${end.slice(11)}`;
    return endDay === startDay ? times : `${times} (finishing ${describeDay(endDay)})`;
}

/** Monday of the current week in Ireland, 'YYYY-MM-DD'. */
function currentMonday(): string {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Dublin' });
    const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();   // 0 = Sunday
    return addDays(today, weekday === 0 ? -6 : 1 - weekday);
}

/**
 * Brings the week's unfilled shifts in line with the staffing needs.
 *
 * A need ("2 chefs, Mon 09:00–13:00") is met by any shift of that role that covers
 * the whole time, so a chef on 09:00–17:00 counts. One long shift can cover several
 * needs (a bartender on 12:30–23:00 covers 12:30–18:00 and 18:00–23:00), but counts
 * once towards each.
 *
 * Unfilled shifts with exactly a need's role and times are that need's placeholders:
 * the function adds placeholders for whatever isn't covered and deletes the ones that
 * staff now cover. It never touches assigned shifts.
 *
 * mode 'keep-others' (after a manager edits one shift): unfilled shifts that don't match
 *   any need are left alone, and count as cover, since the manager may have added them by hand.
 * mode 'replace' ("Fill from staffing needs", or saving the needs): the Unfilled row is
 *   rebuilt from the needs, so unfilled shifts from old needs (or added by hand) are removed.
 *   Only assigned shifts count as cover.
 */
export async function fillFromStaffingNeeds(
    roster: Roster, mode: 'replace' | 'keep-others' = 'replace',
): Promise<{ added: number; removed: number }> {
    const requirements = await loadRequirements();

    const slotKey = (role: string, start: string, end: string) => `${role}|${start}|${end}`;

    // What the template asks for this week. Two lines for the same slot add up.
    const needed = new Map<string, { role: Role; start_at: string; end_at: string; quantity: number }>();
    for (const r of requirements) {
        const day = addDays(roster.week_start, r.day_of_week);
        const start_at = `${day}T${r.start_time}`;
        const end_at = `${r.end_time > r.start_time ? day : addDays(day, 1)}T${r.end_time}`;   // overnight
        const key = slotKey(r.role, start_at, end_at);
        const slot = needed.get(key);
        if (slot) slot.quantity += r.quantity;
        else needed.set(key, { role: r.role, start_at, end_at, quantity: r.quantity });
    }
    if (needed.size === 0 && mode === 'keep-others') return { added: 0, removed: 0 };

    const shifts = await runQuery<RowDataPacket[]>(
        `SELECT ${SHIFT_COLUMNS} FROM shifts WHERE roster_id = ? ORDER BY shift_id`, [roster.roster_id]);
    const isPlaceholder = (s: RowDataPacket) =>
        s.staff_id === null && (mode === 'replace' || needed.has(slotKey(s.role, s.start_at, s.end_at)));

    const toAdd: { role: Role; start_at: string; end_at: string }[] = [];
    // In replace mode, unfilled shifts that match no current need go
    const toRemove: number[] = mode === 'replace'
        ? shifts.filter(s => s.staff_id === null && !needed.has(slotKey(s.role, s.start_at, s.end_at)))
            .map(s => s.shift_id as number)
        : [];
    for (const [key, slot] of needed) {
        // Strings like '2026-12-07T09:00' compare in time order
        const covered = shifts.filter(s => !isPlaceholder(s) && s.role === slot.role &&
            s.start_at <= slot.start_at && s.end_at >= slot.end_at).length;
        const placeholders = shifts.filter(s => s.staff_id === null && slotKey(s.role, s.start_at, s.end_at) === key);
        const wanted = Math.max(0, slot.quantity - covered);

        for (let i = placeholders.length; i < wanted; i++) toAdd.push(slot);
        // Remove the newest spare placeholders first
        toRemove.push(...placeholders.slice(wanted).map(s => s.shift_id as number));
    }
    if (toAdd.length === 0 && toRemove.length === 0) return { added: 0, removed: 0 };

    await withTransaction(async conn => {
        for (const slot of toAdd) {
            await conn.execute(
                'INSERT INTO shifts (roster_id, role, staff_id, start_at, end_at) VALUES (?, ?, NULL, ?, ?)',
                [roster.roster_id, slot.role, slot.start_at, slot.end_at]
            );
        }
        for (const shiftId of toRemove) {
            await conn.execute('DELETE FROM shifts WHERE shift_id = ? AND staff_id IS NULL', [shiftId]);
        }
        await conn.execute('UPDATE rosters SET updated_at = NOW() WHERE roster_id = ?', [roster.roster_id]);
    });
    return { added: toAdd.length, removed: toRemove.length };
}

/**
 * After a manager changes a shift, keeps the Unfilled row in step with the staffing needs
 * (this week or later only; past weeks are left as they were). Returns the week's shifts.
 */
async function refreshUnfilled(roster: Roster, managerId: number): Promise<Shift[]> {
    if (roster.week_start >= currentMonday()) {
        const { added, removed } = await fillFromStaffingNeeds(roster, 'keep-others');
        if (added > 0 || removed > 0) {
            await logAudit(managerId, 'update', 'roster', roster.roster_id,
                { week_start: roster.week_start, unfilled_shifts_added: added, unfilled_shifts_removed: removed });
        }
    }
    return loadShifts(roster.roster_id);
}

async function loadShifts(rosterId: number): Promise<Shift[]> {
    const rows = await runQuery<RowDataPacket[]>(
        `SELECT ${SHIFT_COLUMNS} FROM shifts WHERE roster_id = ? ORDER BY start_at, role`,
        [rosterId]
    );
    return rows.map(toShift);
}

// ---------- /api/rosters (managers only) ----------

export const rostersRouter = Router();
rostersRouter.use(requireAuth, requireManager);

/**
 * GET /api/rosters?week=YYYY-MM-DD (a Monday)
 * The draft roster for that week with all its shifts. Creates a draft if the week
 * has no roster yet, so the frontend always gets a roster_id. A new draft for this
 * week or later starts with unfilled shifts from the staffing needs.
 */
rostersRouter.get('/', async (req: Request, res: Response) => {
    const week = req.query.week;
    if (typeof week !== 'string' || !isMonday(week)) {
        return res.status(400).json({ error: 'week must be a Monday, like 2026-12-07' });
    }

    try {
        // week_start is UNIQUE, so this does nothing if the roster already exists
        const created = await runQuery<ResultSetHeader>('INSERT IGNORE INTO rosters (week_start) VALUES (?)', [week]);

        const [row] = await runQuery<RowDataPacket[]>(`SELECT ${ROSTER_COLUMNS} FROM rosters WHERE week_start = ?`, [week]);
        const roster = toRoster(row);

        // Only the request that actually created the roster fills it, and never for past weeks
        if (created.affectedRows === 1 && week >= currentMonday()) {
            const { added } = await fillFromStaffingNeeds(roster, 'replace');
            if (added > 0) {
                await logAudit((res.locals.user as AuthUser).staff_id, 'create', 'roster', roster.roster_id,
                    { week_start: week, unfilled_shifts_from_staffing_needs: added });
            }
        }

        res.json({ ...roster, shifts: await loadShifts(roster.roster_id) });
    } catch (error) {
        console.error('Load roster failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * POST /api/rosters/:id/shifts  body: { role, staff_id (or null), start_at, end_at, notes? }
 * Returns { shift, shifts }: the new shift, and the week's shifts with the Unfilled row brought up to date.
 */
rostersRouter.post('/:id/shifts', async (req: Request, res: Response) => {
    const manager = res.locals.user as AuthUser;
    const rosterId = idParam(req);
    if (rosterId === null) return res.status(400).json({ error: 'Invalid roster id' });

    const input = parseShiftBody(req.body);
    if ('error' in input) return res.status(400).json({ error: input.error });

    try {
        const roster = await loadRoster(rosterId);
        if (!roster) return res.status(404).json({ error: 'Roster not found' });

        const problem = await checkShiftRules(roster, input, null);
        if (problem) return res.status(409).json({ error: problem });

        const result = await runQuery<ResultSetHeader>(
            `INSERT INTO shifts (roster_id, role, staff_id, start_at, end_at, notes)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [rosterId, input.role, input.staff_id, input.start_at, input.end_at, input.notes]
        );
        await touchRoster(rosterId);
        await logAudit(manager.staff_id, 'create', 'shift', result.insertId, { roster_id: rosterId, ...input });

        const shift = await loadShift(result.insertId);
        res.status(201).json({ shift, shifts: await refreshUnfilled(roster, manager.staff_id) });
    } catch (error) {
        console.error('Add shift failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * POST /api/rosters/:id/fill
 * Rebuilds the Unfilled row from the current staffing needs: adds what nobody covers and
 * removes unfilled shifts that staff now cover or that no need asks for any more.
 * Returns { added, removed, shifts } with the week's full shift list.
 */
rostersRouter.post('/:id/fill', async (req: Request, res: Response) => {
    const manager = res.locals.user as AuthUser;
    const rosterId = idParam(req);
    if (rosterId === null) return res.status(400).json({ error: 'Invalid roster id' });

    try {
        const roster = await loadRoster(rosterId);
        if (!roster) return res.status(404).json({ error: 'Roster not found' });

        const { added, removed } = await fillFromStaffingNeeds(roster, 'replace');
        if (added > 0 || removed > 0) {
            await logAudit(manager.staff_id, 'update', 'roster', rosterId,
                { week_start: roster.week_start, unfilled_shifts_added: added, unfilled_shifts_removed: removed });
        }
        res.json({ added, removed, shifts: await loadShifts(rosterId) });
    } catch (error) {
        console.error('Fill roster failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * PUT /api/rosters/:id/publish
 * Replaces the week's published shifts with a copy of the current draft.
 * Staff only ever see published_shifts, so draft edits stay private until this runs.
 */
rostersRouter.put('/:id/publish', async (req: Request, res: Response) => {
    const manager = res.locals.user as AuthUser;
    const rosterId = idParam(req);
    if (rosterId === null) return res.status(400).json({ error: 'Invalid roster id' });

    try {
        const roster = await loadRoster(rosterId);
        if (!roster) return res.status(404).json({ error: 'Roster not found' });

        const shiftCount = await withTransaction(async (conn: Connection) => {
            // Clear the old copy first, so publishing twice doesn't duplicate shifts
            await conn.execute('DELETE FROM published_shifts WHERE roster_id = ?', [rosterId]);
            const [copied] = await conn.execute<ResultSetHeader>(
                `INSERT INTO published_shifts (shift_id, roster_id, role, staff_id, start_at, end_at, notes)
                 SELECT shift_id, roster_id, role, staff_id, start_at, end_at, notes
                 FROM shifts WHERE roster_id = ?`,
                [rosterId]
            );
            // Set updated_at explicitly so it matches published_at (no "unpublished changes")
            await conn.execute(
                `UPDATE rosters
                 SET status = 'published', published_at = NOW(), published_by = ?, updated_at = published_at
                 WHERE roster_id = ?`,
                [manager.staff_id, rosterId]
            );
            return copied.affectedRows;
        });

        await logAudit(manager.staff_id, 'publish', 'roster', rosterId, { week_start: roster.week_start, shifts: shiftCount });
        res.json(await loadRoster(rosterId));
    } catch (error) {
        console.error('Publish roster failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ---------- /api/shifts (managers only) ----------

export const shiftsRouter = Router();
shiftsRouter.use(requireAuth, requireManager);

/**
 * PUT /api/shifts/:id  body: same as creating a shift (replaces every field)
 * Returns { shift, shifts } like creating one.
 */
shiftsRouter.put('/:id', async (req: Request, res: Response) => {
    const manager = res.locals.user as AuthUser;
    const shiftId = idParam(req);
    if (shiftId === null) return res.status(400).json({ error: 'Invalid shift id' });

    const input = parseShiftBody(req.body);
    if ('error' in input) return res.status(400).json({ error: input.error });

    try {
        const before = await loadShift(shiftId);
        if (!before) return res.status(404).json({ error: 'Shift not found' });
        const roster = await loadRoster(before.roster_id);
        if (!roster) return res.status(404).json({ error: 'Roster not found' });

        const problem = await checkShiftRules(roster, input, shiftId);
        if (problem) return res.status(409).json({ error: problem });

        await runQuery<ResultSetHeader>(
            `UPDATE shifts SET role = ?, staff_id = ?, start_at = ?, end_at = ?, notes = ? WHERE shift_id = ?`,
            [input.role, input.staff_id, input.start_at, input.end_at, input.notes, shiftId]
        );
        await touchRoster(before.roster_id);
        await logAudit(manager.staff_id, 'update', 'shift', shiftId, { before, after: input });

        const shift = await loadShift(shiftId);
        res.json({ shift, shifts: await refreshUnfilled(roster, manager.staff_id) });
    } catch (error) {
        console.error('Update shift failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * DELETE /api/shifts/:id
 * Returns { shifts }. Deleting someone's shift can bring back an unfilled one for the need
 * it was covering; deleting an unfilled shift doesn't refill it (the manager meant to remove it).
 */
shiftsRouter.delete('/:id', async (req: Request, res: Response) => {
    const manager = res.locals.user as AuthUser;
    const shiftId = idParam(req);
    if (shiftId === null) return res.status(400).json({ error: 'Invalid shift id' });

    try {
        const before = await loadShift(shiftId);
        if (!before) return res.status(404).json({ error: 'Shift not found' });

        const roster = await loadRoster(before.roster_id);
        if (!roster) return res.status(404).json({ error: 'Roster not found' });

        await runQuery<ResultSetHeader>('DELETE FROM shifts WHERE shift_id = ?', [shiftId]);
        await touchRoster(before.roster_id);
        await logAudit(manager.staff_id, 'delete', 'shift', shiftId, { before });

        const shifts = before.staff_id === null
            ? await loadShifts(roster.roster_id)
            : await refreshUnfilled(roster, manager.staff_id);
        res.json({ shifts });
    } catch (error) {
        console.error('Delete shift failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ---------- /api/rota (everyone signed in) ----------

export const rotaRouter = Router();
rotaRouter.use(requireAuth);

/**
 * GET /api/rota?week=YYYY-MM-DD (a Monday)
 * The PUBLISHED shifts for that week, for the Home page. Empty if not published yet.
 */
rotaRouter.get('/', async (req: Request, res: Response) => {
    const week = req.query.week;
    if (typeof week !== 'string' || !isMonday(week)) {
        return res.status(400).json({ error: 'week must be a Monday, like 2026-12-07' });
    }

    try {
        const [roster] = await runQuery<RowDataPacket[]>(
            `SELECT roster_id, DATE_FORMAT(published_at, '%Y-%m-%dT%H:%i') AS published_at
             FROM rosters WHERE week_start = ? AND status = 'published'`,
            [week]
        );
        if (!roster) return res.json({ week_start: week, published_at: null, shifts: [] });

        // Names only, no emails: every staff member can see this
        const rows = await runQuery<RowDataPacket[]>(
            `SELECT ps.shift_id, ps.role, ps.staff_id, s.first_name, s.last_name,
                    DATE_FORMAT(ps.start_at, '%Y-%m-%dT%H:%i') AS start_at,
                    DATE_FORMAT(ps.end_at, '%Y-%m-%dT%H:%i') AS end_at,
                    ps.notes
             FROM published_shifts ps
             LEFT JOIN staff s ON s.staff_id = ps.staff_id
             WHERE ps.roster_id = ?
             ORDER BY ps.start_at, ps.role`,
            [roster.roster_id]
        );

        res.json({
            week_start: week,
            published_at: roster.published_at,
            shifts: rows.map(row => ({
                shift_id: row.shift_id,
                role: row.role,
                staff_id: row.staff_id,
                first_name: row.first_name,
                last_name: row.last_name,
                start_at: row.start_at,
                end_at: row.end_at,
                notes: row.notes,
            })),
        });
    } catch (error) {
        console.error('Load rota failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

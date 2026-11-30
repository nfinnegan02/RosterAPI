import { Router, type Request, type Response } from 'express';
import { type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { runQuery } from './dbconn.ts';
import { requireAuth, requireManager, type AuthUser } from './auth.ts';
import { logAudit } from './audit.ts';

/** One availability rule as the frontend sees it. Dates/times are plain strings to avoid timezone shifts. */
type AvailabilityEntry = {
    availability_id: number;
    day_of_week: number | null;   // 0 = Monday ... 6 = Sunday (repeats weekly)
    specific_date: string | null; // 'YYYY-MM-DD' (one-off)
    start_time: string | null;    // 'HH:MM', null = whole day
    end_time: string | null;
    is_available: boolean;
    note: string | null;
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Today's date on the server as 'YYYY-MM-DD' (local time, not UTC). */
function today(): string {
    return new Date().toLocaleDateString('en-CA');
}

function isRealDate(value: string): boolean {
    const date = new Date(`${value}T00:00:00`);
    return !Number.isNaN(date.getTime()) && date.toLocaleDateString('en-CA') === value;
}

const SELECT_ENTRY = `
    SELECT availability_id, day_of_week,
           DATE_FORMAT(specific_date, '%Y-%m-%d') AS specific_date,
           TIME_FORMAT(start_time, '%H:%i') AS start_time,
           TIME_FORMAT(end_time, '%H:%i') AS end_time,
           is_available, note
    FROM availability`;

function toEntry(row: RowDataPacket): AvailabilityEntry {
    return {
        availability_id: row.availability_id,
        day_of_week: row.day_of_week,
        specific_date: row.specific_date,
        start_time: row.start_time,
        end_time: row.end_time,
        is_available: Boolean(row.is_available),
        note: row.note,
    };
}

export const availabilityRouter = Router();
availabilityRouter.use(requireAuth);

/**
 * GET /api/availability/me
 * The signed-in user's weekly pattern plus one-off dates from today onwards.
 */
availabilityRouter.get('/me', async (req: Request, res: Response) => {
    const user = res.locals.user as AuthUser;
    try {
        const rows = await runQuery<RowDataPacket[]>(
            `${SELECT_ENTRY}
             WHERE staff_id = ? AND (specific_date IS NULL OR specific_date >= CURDATE())
             ORDER BY specific_date IS NOT NULL, day_of_week, specific_date, start_time`,
            [user.staff_id]
        );
        res.json(rows.map(toEntry));
    } catch (error) {
        console.error('Load availability failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * GET /api/availability?week=YYYY-MM-DD  (MANAGER ONLY, for building the roster)
 * Everyone's weekly patterns plus their one-off dates in the 7 days from `week`.
 * Each entry also has staff_id.
 */
availabilityRouter.get('/', requireManager, async (req: Request, res: Response) => {
    const week = req.query.week;
    if (typeof week !== 'string' || !DATE_PATTERN.test(week) || !isRealDate(week)) {
        return res.status(400).json({ error: 'week must be a date like 2026-12-07' });
    }

    try {
        const rows = await runQuery<RowDataPacket[]>(
            `SELECT staff_id, availability_id, day_of_week,
                    DATE_FORMAT(specific_date, '%Y-%m-%d') AS specific_date,
                    TIME_FORMAT(start_time, '%H:%i') AS start_time,
                    TIME_FORMAT(end_time, '%H:%i') AS end_time,
                    is_available, note
             FROM availability
             WHERE specific_date IS NULL OR specific_date BETWEEN ? AND DATE_ADD(?, INTERVAL 6 DAY)
             ORDER BY staff_id, specific_date IS NOT NULL, day_of_week, specific_date, start_time`,
            [week, week]
        );
        res.json(rows.map(row => ({ staff_id: row.staff_id, ...toEntry(row) })));
    } catch (error) {
        console.error('Load week availability failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * POST /api/availability  (always for the signed-in user; staff_id is never taken from the body)
 * body: { repeat: 'weekly' | 'date', day_of_week?, specific_date?, all_day: boolean,
 *         start_time?, end_time?, is_available: boolean, note? }
 */
availabilityRouter.post('/', async (req: Request, res: Response) => {
    const user = res.locals.user as AuthUser;
    const { repeat, day_of_week, specific_date, all_day, start_time, end_time, is_available, note } = req.body ?? {};

    let dayOfWeek: number | null = null;
    let specificDate: string | null = null;
    if (repeat === 'weekly') {
        if (!Number.isInteger(day_of_week) || day_of_week < 0 || day_of_week > 6) {
            return res.status(400).json({ error: 'Choose a day of the week' });
        }
        dayOfWeek = day_of_week;
    } else if (repeat === 'date') {
        if (typeof specific_date !== 'string' || !DATE_PATTERN.test(specific_date) || !isRealDate(specific_date)) {
            return res.status(400).json({ error: 'Choose a valid date' });
        }
        if (specific_date < today()) {
            return res.status(400).json({ error: "The date can't be in the past" });
        }
        specificDate = specific_date;
    } else {
        return res.status(400).json({ error: 'Choose weekly or a specific date' });
    }

    let startTime: string | null = null;
    let endTime: string | null = null;
    if (all_day !== true) {
        if (typeof start_time !== 'string' || !TIME_PATTERN.test(start_time) ||
            typeof end_time !== 'string' || !TIME_PATTERN.test(end_time)) {
            return res.status(400).json({ error: 'Enter a start and end time, or choose all day' });
        }
        if (end_time <= start_time) {
            return res.status(400).json({ error: 'End time must be after start time' });
        }
        startTime = start_time;
        endTime = end_time;
    }

    if (typeof is_available !== 'boolean') {
        return res.status(400).json({ error: 'Choose available or unavailable' });
    }
    if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 255)) {
        return res.status(400).json({ error: 'Note must be 255 characters or fewer' });
    }
    const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null;

    try {
        const result = await runQuery(
            `INSERT INTO availability (staff_id, day_of_week, specific_date, start_time, end_time, is_available, note)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [user.staff_id, dayOfWeek, specificDate, startTime, endTime, is_available, cleanNote]
        ) as unknown as ResultSetHeader;

        const [row] = await runQuery<RowDataPacket[]>(`${SELECT_ENTRY} WHERE availability_id = ?`, [result.insertId]);
        const entry = toEntry(row);
        await logAudit(user.staff_id, 'create', 'availability', entry.availability_id, { ...entry });
        res.status(201).json(entry);
    } catch (error) {
        console.error('Save availability failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

/** DELETE /api/availability/:id  (only your own entries) */
availabilityRouter.delete('/:id', async (req: Request, res: Response) => {
    const user = res.locals.user as AuthUser;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid id' });
    }

    try {
        const result = await runQuery(
            'DELETE FROM availability WHERE availability_id = ? AND staff_id = ?',
            [id, user.staff_id]
        ) as unknown as ResultSetHeader;

        if (result.affectedRows === 0) {
            // Same answer whether it doesn't exist or belongs to someone else
            return res.status(404).json({ error: 'Availability entry not found' });
        }
        await logAudit(user.staff_id, 'delete', 'availability', id);
        res.status(204).end();
    } catch (error) {
        console.error('Delete availability failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

import { Router, type Request, type Response } from 'express';
import { type RowDataPacket } from 'mysql2/promise';
import { runQuery, withTransaction } from './dbconn.ts';
import { requireAuth, requireManager, type AuthUser } from './auth.ts';
import { logAudit } from './audit.ts';
import { isRole, type Role } from './object/Role.ts';

/**
 * Staffing needs: a weekly template of how many people of each role are needed,
 * e.g. "Saturday: 3 waiters, 17:00–23:00". Rosters use it to create unfilled shifts.
 */
export type StaffingRequirement = {
    requirement_id: number;
    day_of_week: number;   // 0 = Monday ... 6 = Sunday
    role: Role;
    start_time: string;    // 'HH:MM'
    end_time: string;      // 'HH:MM'; at or before start_time = finishes the next day
    quantity: number;
};

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_QUANTITY = 50;
const MAX_REQUIREMENTS = 200;

export async function loadRequirements(): Promise<StaffingRequirement[]> {
    const rows = await runQuery<RowDataPacket[]>(
        `SELECT requirement_id, day_of_week, role,
                TIME_FORMAT(start_time, '%H:%i') AS start_time,
                TIME_FORMAT(end_time, '%H:%i') AS end_time,
                quantity
         FROM staffing_requirements
         ORDER BY day_of_week, start_time, role`
    );
    return rows as StaffingRequirement[];
}

type RequirementInput = Omit<StaffingRequirement, 'requirement_id'>;

/** Checks the list sent by the client. Returns the cleaned list or an error message. */
function parseRequirements(body: unknown): RequirementInput[] | { error: string } {
    const list = (body as { requirements?: unknown })?.requirements;
    if (!Array.isArray(list)) return { error: 'requirements must be a list' };
    if (list.length > MAX_REQUIREMENTS) return { error: `At most ${MAX_REQUIREMENTS} staffing needs` };

    const clean: RequirementInput[] = [];
    for (const [i, item] of list.entries()) {
        const { day_of_week, role, start_time, end_time, quantity } = (item ?? {}) as Record<string, unknown>;
        const line = `Line ${i + 1}`;
        if (!Number.isInteger(day_of_week) || (day_of_week as number) < 0 || (day_of_week as number) > 6) {
            return { error: `${line}: choose a day` };
        }
        if (!isRole(role)) return { error: `${line}: choose a role` };
        if (typeof start_time !== 'string' || !TIME_PATTERN.test(start_time)) return { error: `${line}: start time must be like 09:00` };
        if (typeof end_time !== 'string' || !TIME_PATTERN.test(end_time)) return { error: `${line}: end time must be like 17:00` };
        if (start_time === end_time) return { error: `${line}: start and end times are the same` };
        if (!Number.isInteger(quantity) || (quantity as number) < 1 || (quantity as number) > MAX_QUANTITY) {
            return { error: `${line}: number needed must be from 1 to ${MAX_QUANTITY}` };
        }
        clean.push({ day_of_week: day_of_week as number, role, start_time, end_time, quantity: quantity as number });
    }
    return clean;
}

// ---------- /api/staffing (managers only) ----------

export const staffingRouter = Router();
staffingRouter.use(requireAuth, requireManager);

/** GET /api/staffing: the weekly staffing needs. */
staffingRouter.get('/', async (req: Request, res: Response) => {
    try {
        res.json(await loadRequirements());
    } catch (error) {
        console.error('Load staffing needs failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * PUT /api/staffing  body: { requirements: [{ day_of_week, role, start_time, end_time, quantity }] }
 * Replaces the whole template (the editor always sends the full list).
 */
staffingRouter.put('/', async (req: Request, res: Response) => {
    const manager = res.locals.user as AuthUser;
    const input = parseRequirements(req.body);
    if ('error' in input) return res.status(400).json({ error: input.error });

    try {
        const before = await loadRequirements();
        await withTransaction(async conn => {
            await conn.execute('DELETE FROM staffing_requirements');
            for (const r of input) {
                await conn.execute(
                    `INSERT INTO staffing_requirements (day_of_week, role, start_time, end_time, quantity)
                     VALUES (?, ?, ?, ?, ?)`,
                    [r.day_of_week, r.role, r.start_time, r.end_time, r.quantity]
                );
            }
        });
        const strip = (list: RequirementInput[]) =>
            list.map(({ day_of_week, role, start_time, end_time, quantity }) => ({ day_of_week, role, start_time, end_time, quantity }));
        await logAudit(manager.staff_id, 'update', 'staffing', null, { before: strip(before), after: strip(input) });

        res.json(await loadRequirements());
    } catch (error) {
        console.error('Save staffing needs failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

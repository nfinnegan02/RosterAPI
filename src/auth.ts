import { Router, type Request, type Response, type NextFunction } from 'express';
import { type RowDataPacket } from 'mysql2/promise';
import { runQuery } from './dbconn.ts';
import { type Staff } from './object/Staff.ts';
import { idTokenVerifier } from './cognito.ts';
import { logAudit } from './audit.ts';

/** Shared info about the signed-in user. */
export type AuthUser = Pick<Staff, 'staff_id' | 'first_name' | 'last_name' | 'access_level'>;

const USER_COLUMNS = 'staff_id, first_name, last_name, access_level';

/**
 * Finds the active staff member for a Cognito user.
 * Normally by their Cognito id (sub). The first time someone signs in whose row
 * isn't linked yet (e.g. the seeded admin), it matches on their verified email
 * and saves the link, so later sign-ins use the sub.
 */
async function findStaffForToken(sub: string, email: unknown, emailVerified: unknown): Promise<AuthUser | null> {
    const bySub = await runQuery<(AuthUser & RowDataPacket)[]>(
        `SELECT ${USER_COLUMNS} FROM staff WHERE cognito_sub = ? AND is_active = TRUE`,
        [sub]
    );
    if (bySub[0]) return bySub[0];

    if (typeof email !== 'string' || emailVerified !== true) return null;
    const byEmail = await runQuery<(AuthUser & RowDataPacket)[]>(
        `SELECT ${USER_COLUMNS} FROM staff WHERE email = ? AND cognito_sub IS NULL AND is_active = TRUE`,
        [email.toLowerCase()]
    );
    if (!byEmail[0]) return null;
    await runQuery('UPDATE staff SET cognito_sub = ? WHERE staff_id = ?', [sub, byEmail[0].staff_id]);
    return byEmail[0];
}

// ---------- Middleware ----------

/**
 * Lets the request through only with a valid Cognito ID token
 * (header "Authorization: Bearer <token>", added by the frontend's api.js).
 * Sets res.locals.user to the staff member freshly loaded from the database,
 * so demoted or deactivated staff lose access immediately.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) {
        return res.status(401).json({ error: 'Not signed in' });
    }

    let claims;
    try {
        claims = await idTokenVerifier.verify(token);
    } catch {
        return res.status(401).json({ error: 'Session expired, please sign in again' });
    }

    try {
        const user = await findStaffForToken(claims.sub, claims.email, claims.email_verified);
        if (!user) {
            // Signed in to Cognito, but not (or no longer) an active member of staff here
            return res.status(403).json({ error: 'Your account is not active. Ask a manager for access.', code: 'NO_STAFF_ACCOUNT' });
        }
        res.locals.user = user;
        next();
    } catch (error) {
        console.error('Auth lookup failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
}

/** Use after requireAuth on any route that changes data. */
export function requireManager(req: Request, res: Response, next: NextFunction) {
    const user = res.locals.user as AuthUser | undefined;
    if (user?.access_level !== 'manager') {
        void logAudit(user?.staff_id ?? null, 'denied', 'staff', null, { method: req.method, path: req.originalUrl });
        return res.status(403).json({ error: 'Manager access required' });
    }
    next();
}

// ---------- Routes (mounted at /api/auth) ----------
// Signing in, out and changing passwords happen in Cognito, not here.

export const authRouter = Router();

/** GET /api/auth/me: who the token belongs to, as a staff member. */
authRouter.get('/me', requireAuth, (req: Request, res: Response) => {
    res.json(res.locals.user);
});

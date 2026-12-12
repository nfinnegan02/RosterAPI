/**
 * Creates one demo manager account, e.g. for a lecturer to evaluate the app:   npm run demo-user
 *
 * Needs in .env (or on the command line):
 *   DEMO_EMAIL     the sign-in email, e.g. you+lecturer@gmail.com (Gmail delivers "plus" addresses
 *                  to your own inbox, so password-reset emails still reach you)
 *   DEMO_PASSWORD  a permanent password meeting the user pool's password rules
 *
 * No invite email is sent and no password change is forced on first sign-in.
 * MFA is skipped only if the user pool's MFA setting is "Optional" (it can't be turned off per user
 * while the pool says "Required").
 * Safe to run again: an email already in the database is left alone.
 * To remove access after grading, deactivate the person on the Staff page.
 */
import { type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { runQuery, withTransaction, closeConnection } from './dbconn.ts';
import { findCognitoUser, createTestCognitoUser } from './cognito.ts';

const email = process.env.DEMO_EMAIL?.trim().toLowerCase();
const password = process.env.DEMO_PASSWORD;
if (!email?.includes('@') || !password) {
    console.error('Set DEMO_EMAIL and DEMO_PASSWORD, e.g.\n' +
        '  DEMO_EMAIL=you+lecturer@gmail.com DEMO_PASSWORD=\'Demo-pass-123!\' npm run demo-user');
    process.exit(1);
}

console.log(`Creating demo manager in ${process.env.MYSQL_HOST || 'localhost'} / ${process.env.MYSQL_DATABASE}`);
try {
    const existing = await runQuery<RowDataPacket[]>('SELECT staff_id FROM staff WHERE email = ?', [email]);
    if (existing.length > 0) {
        console.log(`Skipped ${email}: already in the database`);
    } else {
        await withTransaction(async conn => {
            const [result] = await conn.execute<ResultSetHeader>(
                `INSERT INTO staff (first_name, last_name, email, access_level) VALUES ('Demo', 'Lecturer', ?, 'manager')`,
                [email]
            );
            await conn.execute(`INSERT INTO staff_roles (staff_id, role, is_primary) VALUES (?, 'host', TRUE)`,
                [result.insertId]);

            // Last, so a Cognito error rolls back the database rows too
            const sub = await findCognitoUser(email) ?? await createTestCognitoUser(email, password);
            await conn.execute('UPDATE staff SET cognito_sub = ? WHERE staff_id = ?', [sub, result.insertId]);
        });
        console.log(`Added demo manager ${email}. Sign in with the DEMO_PASSWORD you gave.`);
    }
} catch (error) {
    console.error('\nStopped:', (error as Error).message);
    process.exitCode = 1;
} finally {
    await closeConnection();
}

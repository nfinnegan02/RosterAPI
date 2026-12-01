import { type RowDataPacket } from 'mysql2/promise';
import { runQuery } from './dbconn.ts';
import { findCognitoUser, inviteCognitoUser } from './cognito.ts';

/**
 * Creates the first manager from .env if they don't exist yet:
 *  - a staff row in the database, and
 *  - a Cognito user, which makes Cognito email them a temporary password.
 * ADMIN_EMAIL must be a real inbox you can read.
 * If either already exists it is left alone.
 */
export async function ensureAdmin(): Promise<void> {
    const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    if (!email) {
        console.warn('ADMIN_EMAIL not set in .env, skipping admin seed');
        return;
    }

    const existing = await runQuery<RowDataPacket[]>('SELECT staff_id, cognito_sub FROM staff WHERE email = ?', [email]);
    if (existing.length === 0) {
        await runQuery(
            `INSERT INTO staff (first_name, last_name, email, access_level) VALUES (?, ?, ?, 'manager')`,
            [process.env.ADMIN_FIRST_NAME || 'Admin', process.env.ADMIN_LAST_NAME || 'User', email]
        );
        console.log(`Seeded admin staff record ${email}`);
    } else if (existing[0].cognito_sub) {
        return;   // already linked to a Cognito user
    }

    // A Cognito problem (e.g. no AWS credentials yet) shouldn't stop the API starting
    try {
        if (await findCognitoUser(email)) {
            console.log(`Admin ${email} already exists in Cognito; it links on first sign-in`);
        } else {
            await inviteCognitoUser(email);
            console.log(`Created admin ${email} in Cognito: check that inbox for the temporary password`);
        }
    } catch (error) {
        console.error(`Could not set up admin ${email} in Cognito:`, (error as Error).message);
    }
}

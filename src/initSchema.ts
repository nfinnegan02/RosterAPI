import { type RowDataPacket } from 'mysql2/promise';
import { runQuery, runFileQuery } from './dbconn.ts';

export async function ensureSchema(): Promise<void> {
    const rows = await runQuery<RowDataPacket[]>(
        'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()'
    );

    if (rows[0].n > 0) {
        console.log('Schema is already initialized.');
        await upgradeToCognito();
    } else {
        await runFileQuery(new URL('../db/init/01-schema.sql', import.meta.url));
        console.log('Schema initialized successfully.');
    }
    await addStaffingTable();
}

/** Adds the staffing needs table (02-staffing.sql) to databases that don't have it yet. */
async function addStaffingTable(): Promise<void> {
    const found = await runQuery<RowDataPacket[]>(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'staffing_requirements'`
    );
    if (found.length > 0) return;
    await runFileQuery(new URL('../db/init/02-staffing.sql', import.meta.url));
    console.log('Added the staffing_requirements table');
}

/**
 * Databases created before the move to Cognito have password columns and no cognito_sub.
 * Brings them in line with 01-schema.sql. Does nothing once done.
 */
async function upgradeToCognito(): Promise<void> {
    const columns = await runQuery<RowDataPacket[]>(
        `SELECT COLUMN_NAME AS name FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = 'staff'`
    );
    const has = (name: string) => columns.some(c => c.name === name);

    if (!has('cognito_sub')) {
        await runQuery(
            "ALTER TABLE staff ADD COLUMN cognito_sub varchar(64) UNIQUE COMMENT 'links the row to the Amazon Cognito user (passwords live in Cognito)' AFTER email"
        );
        console.log('Added staff.cognito_sub');
    }
    // Passwords are Cognito's job now: don't keep old hashes lying around
    for (const old of ['password_hash', 'must_change_password']) {
        if (has(old)) {
            await runQuery(`ALTER TABLE staff DROP COLUMN ${old}`);
            console.log(`Removed old column staff.${old}`);
        }
    }
}

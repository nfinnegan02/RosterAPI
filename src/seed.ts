/**
 * Sample staff for testing and demos:   npm run seed
 *
 * Needs in .env (or on the command line):
 *   SEED_EMAIL     your real address, e.g. you@gmail.com. Each person gets a "plus" version of it
 *                  (you+chef1@gmail.com ...). Cognito sees different users; Gmail delivers them
 *                  all to your inbox, so "forgot password" emails still reach you.
 *   SEED_PASSWORD  one password for all of them. It must meet the user pool's password rules
 *                  (by default 8+ characters with upper case, lower case, a number and a symbol).
 *
 * No invite emails are sent. Each person still sets up MFA the first time they sign in.
 * Safe to run again: anyone whose email is already in the database is skipped.
 */
import { type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { runQuery, withTransaction, closeConnection } from './dbconn.ts';
import { findCognitoUser, createTestCognitoUser } from './cognito.ts';
import { type Role } from './object/Role.ts';

type Availability = {
    day?: number;             // 0 = Monday ... 6 = Sunday, every week
    date?: string;            // or one specific date, 'YYYY-MM-DD'
    from?: string;            // 'HH:MM'; leave out from/to for all day
    to?: string;
    available: boolean;       // true = shift request, false = can't work
    note?: string;
};

type SeedPerson = {
    tag: string;              // goes after the + in the email
    first_name: string;
    last_name: string;
    access_level: 'manager' | 'staff';
    roles: Role[];            // the first one is their primary role
    min_rest_hours?: number;
    max_weekly_hours?: number;
    availability?: Availability[];
};

/** 'YYYY-MM-DD' for the given weekday (0 = Monday) of next week. */
function nextWeek(dayIndex: number): string {
    const d = new Date();
    const daysToMonday = ((8 - d.getDay()) % 7) || 7;
    d.setDate(d.getDate() + daysToMonday + dayIndex);
    return d.toLocaleDateString('en-CA');   // en-CA formats as YYYY-MM-DD
}

const PEOPLE: SeedPerson[] = [
    {
        tag: 'manager', first_name: 'Aoife', last_name: 'Byrne', access_level: 'manager',
        roles: ['host', 'waiter'],
    },
    {
        tag: 'chef1', first_name: 'Ciarán', last_name: 'Murphy', access_level: 'staff',
        roles: ['chef', 'kitchen_porter'], max_weekly_hours: 40,
        availability: [{ day: 6, available: false, note: 'Never works Sundays' }],
    },
    {
        tag: 'chef2', first_name: 'Sinéad', last_name: 'Kelly', access_level: 'staff',
        roles: ['chef'],
        availability: [
            { date: nextWeek(5), available: false, note: 'Wedding' },
            { date: nextWeek(3), from: '11:00', to: '16:00', available: true, note: 'Can cover a lunch' },
        ],
    },
    {
        tag: 'kp', first_name: 'Darragh', last_name: "O'Brien", access_level: 'staff',
        roles: ['kitchen_porter'],
        availability: [{ day: 5, available: true, note: 'Wants Saturday hours' }],
    },
    {
        tag: 'waiter', first_name: 'Niamh', last_name: 'Walsh', access_level: 'staff',
        roles: ['waiter', 'host'], max_weekly_hours: 25,
        availability: [
            { day: 0, available: false, note: 'College' },
            { day: 1, available: false, note: 'College' },
        ],
    },
    {
        tag: 'bar', first_name: 'Conor', last_name: 'Ryan', access_level: 'staff',
        roles: ['bartender', 'waiter'],
        availability: [{ day: 4, from: '17:00', to: '23:00', available: true, note: 'Happy to do extra bar shifts' }],
    },
    {
        tag: 'reception', first_name: 'Róisín', last_name: 'Doyle', access_level: 'staff',
        roles: ['receptionist', 'host'],
        availability: [{ day: 2, from: '09:00', to: '13:00', available: false, note: 'School run' }],
    },
    {
        tag: 'housekeeping', first_name: 'Seán', last_name: 'McCarthy', access_level: 'staff',
        roles: ['housekeeping'], min_rest_hours: 12,
    },
];

function plusAddress(email: string, tag: string): string {
    const [local, domain] = email.trim().toLowerCase().split('@');
    return `${local}+${tag}@${domain}`;
}

async function seedPerson(person: SeedPerson, email: string, password: string): Promise<boolean> {
    const existing = await runQuery<RowDataPacket[]>('SELECT staff_id FROM staff WHERE email = ?', [email]);
    if (existing.length > 0) return false;

    await withTransaction(async conn => {
        const [result] = await conn.execute<ResultSetHeader>(
            `INSERT INTO staff (first_name, last_name, email, access_level, min_rest_hours, max_weekly_hours)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [person.first_name, person.last_name, email, person.access_level,
             person.min_rest_hours ?? 11, person.max_weekly_hours ?? null]
        );
        const staffId = result.insertId;

        for (const role of person.roles) {
            await conn.execute('INSERT INTO staff_roles (staff_id, role, is_primary) VALUES (?, ?, ?)',
                [staffId, role, role === person.roles[0]]);
        }
        for (const a of person.availability ?? []) {
            await conn.execute(
                `INSERT INTO availability (staff_id, day_of_week, specific_date, start_time, end_time, is_available, note)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [staffId, a.day ?? null, a.date ?? null, a.from ?? null, a.to ?? null, a.available, a.note ?? null]
            );
        }

        // Last, so a Cognito error rolls back the database rows too
        const sub = await findCognitoUser(email) ?? await createTestCognitoUser(email, password);
        await conn.execute('UPDATE staff SET cognito_sub = ? WHERE staff_id = ?', [sub, staffId]);
    });
    return true;
}

const seedEmail = process.env.SEED_EMAIL;
const seedPassword = process.env.SEED_PASSWORD;
if (!seedEmail?.includes('@') || !seedPassword) {
    console.error('Set SEED_EMAIL (your email) and SEED_PASSWORD, e.g.\n' +
        '  SEED_EMAIL=you@gmail.com SEED_PASSWORD=\'Test-pass-123\' npm run seed');
    process.exit(1);
}

console.log(`Seeding sample staff into ${process.env.MYSQL_HOST || 'localhost'} / ${process.env.MYSQL_DATABASE}`);
try {
    for (const person of PEOPLE) {
        const email = plusAddress(seedEmail, person.tag);
        const added = await seedPerson(person, email, seedPassword);
        console.log(`${added ? 'Added  ' : 'Skipped'} ${person.first_name} ${person.last_name} <${email}>` +
            ` (${person.access_level}: ${person.roles.join(', ')})${added ? '' : ': already in the database'}`);
    }
    console.log(`\nAll sample staff sign in with the SEED_PASSWORD you gave, then set up MFA.`);
} catch (error) {
    console.error('\nSeeding stopped:', (error as Error).message);
    process.exitCode = 1;
} finally {
    await closeConnection();
}

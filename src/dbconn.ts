import mysql, { type Connection, type ConnectionOptions, type Pool } from 'mysql2/promise';
import { readFile } from 'node:fs/promises';

const host = process.env.MYSQL_HOST || 'localhost';

const dbConfig: ConnectionOptions = {
    host,
    port: parseInt(process.env.MYSQL_PORT || '3306', 10),
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
    // On AWS RDS, encrypt the connection and check the server's certificate
    // against Amazon's CA bundle (built into mysql2). Local Docker stays plain.
    ...(host.endsWith('.rds.amazonaws.com') && { ssl: 'Amazon RDS' }),
};

/**
 * A pool instead of one shared connection: if a connection drops
 * (RDS restart, idle timeout) the pool replaces it instead of every
 * later query failing, and requests can run queries at the same time.
 */
const pool: Pool = mysql.createPool({
    ...dbConfig,
    connectionLimit: 10,
    enableKeepAlive: true,
});

/**
 * Quick test to see if the database is reachable. If not, exit the process.
 */
try {
    const conn = await pool.getConnection();
    await conn.ping();
    conn.release();
    console.log(`Connected to MySQL database${dbConfig.ssl ? ' (SSL)' : ''}`);
}
catch (error) {
    console.error('Error connecting to MySQL database:', error);
    process.exit(1);
}

export default pool;

/**
 * Opens a NEW temporary connection with extra settings
 * (e.g. { multipleStatements: true }). Close it with closeConnection(conn).
 */
export async function getConnection(options: Partial<ConnectionOptions> = {}): Promise<Connection> {
    return mysql.createConnection({ ...dbConfig, ...options });
}

/**
 * No argument: closes the pool (use on shutdown only).
 * With a connection: closes just that one.
 */
export async function closeConnection(conn?: Connection): Promise<void> {
    if (conn) {
        await conn.end();
        return;
    }
    await pool.end();
    console.log('MySQL database pool closed');
}

/**
 * SELECT: runQuery<RowDataPacket[]>(...) returns the rows.
 * INSERT/UPDATE/DELETE: runQuery<ResultSetHeader>(...) returns { insertId, affectedRows, ... }.
 */
export async function runQuery<T extends mysql.RowDataPacket[] | mysql.ResultSetHeader = mysql.RowDataPacket[]>(
    query: string,
    params?: any[]
): Promise<T> {
    const [rows] = await pool.execute<T>(query, params);
    return rows;
}

/** Runs a whole .sql file (many statements) on a temporary connection. */
export async function runFileQuery(filePath: string | URL): Promise<void> {
    const sql = await readFile(filePath, 'utf-8');
    const fileConn = await getConnection({ multipleStatements: true });
    try {
        await fileConn.query(sql);   // query(), not execute(): execute only allows one statement
    } finally {
        await closeConnection(fileConn);   // closes only the temporary connection
    }
}

/**
 * Runs several queries as one all-or-nothing unit on a connection borrowed
 * from the pool, so other requests' queries can't end up inside the transaction.
 */
export async function withTransaction<T>(work: (conn: Connection) => Promise<T>): Promise<T> {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const result = await work(conn);
        await conn.commit();
        return result;
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();   // back to the pool, not closed
    }
}

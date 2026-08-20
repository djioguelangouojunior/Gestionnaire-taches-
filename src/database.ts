import { Pool } from "pg";

const pool = new Pool({
    host: "localhost",
    port: 5432,
    database: "gestionnaire_taches",
    user: "postgres",
    password: process.env.POSTGRES_PASSWORD
});

export async function initializeDatabase(): Promise<void> {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS tasks (
            id SERIAL PRIMARY KEY,
            title TEXT NOT NULL CHECK (char_length(trim(title)) > 0),
            description TEXT NOT NULL DEFAULT '',
            due_date DATE,
            priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
            status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'done')),
            deleted_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
}

export default pool;